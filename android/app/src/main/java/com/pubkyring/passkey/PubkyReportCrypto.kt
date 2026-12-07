package to.pubkyring.passkey

import androidx.annotation.VisibleForTesting
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import to.pubkyring.BuildConfig

/**
 * RFC 9180 HPKE Base mode (DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM) sealing for
 * encrypted passkey refusal reports. Uses Android API 34+ JCA/Conscrypt (BoringSSL) primitives
 * with zero extra dependencies.
 *
 * Wire format: 0x02 (version) || enc (32 bytes) || ciphertext || tag (16 bytes).
 * Twin of ios/PubkyRingCredentialProvider/PasskeyReport.swift and
 * scripts/passkey/protocol-reference.js.
 */
object PubkyReportCrypto {
  const val VERSION: Byte = 2
  const val HINT_VERSION: Byte = 1
  private const val NONCE_LENGTH = 16
  private const val X25519_KEY_LENGTH = 32
  private const val HINT_SECRET_LENGTH = 32
  private const val HINT_GCM_NONCE_LENGTH = 12
  private const val HINT_BODY_LENGTH = 1 + HINT_GCM_NONCE_LENGTH + 2 + 16
  private const val GCM_TAG_BITS = 128

  private val HPKE_V1 = "HPKE-v1".toByteArray(Charsets.US_ASCII)
  private val KEM_SUITE_ID =
      "KEM".toByteArray(Charsets.US_ASCII) + byteArrayOf(0x00, 0x20)
  private val HPKE_SUITE_ID =
      "HPKE".toByteArray(Charsets.US_ASCII) +
          byteArrayOf(0x00, 0x20, 0x00, 0x01, 0x00, 0x02)
  private val REPORT_HPKE_INFO = "pubky-ring-webauthn-report-v1/hpke".toByteArray(Charsets.UTF_8)
  private val REPORT_AAD_PREFIX = "pubky-ring-webauthn-report-v1/aad".toByteArray(Charsets.UTF_8)
  private val HINT_KEY_INFO = "pubky-ring-passkey-hint-v1/key".toByteArray(Charsets.UTF_8)
  private val HINT_AAD = "pubky-ring-passkey-hint-v1/aad".toByteArray(Charsets.UTF_8)

  // RFC 8410 DER prefixes for raw 32-byte X25519 keys.
  private val X25519_PKCS8_PREFIX =
      byteArrayOf(
          0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
          0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
      )
  private val X25519_SPKI_PREFIX =
      byteArrayOf(
          0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65,
          0x6e, 0x03, 0x21, 0x00,
      )
  // X25519 basepoint u = 9 (little-endian), used only for deterministic vector testing.
  private val X25519_BASEPOINT = ByteArray(X25519_KEY_LENGTH).apply { this[0] = 9 }

  private val REASON_REGEX = Regex("^[a-z0-9_]+$")
  private const val BASE64URL_ALPHABET =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

  fun isValidReason(reason: String): Boolean = REASON_REGEX.matches(reason)

  fun reportAad(nonce: ByteArray, rpId: String): ByteArray =
      REPORT_AAD_PREFIX + byteArrayOf(0) + nonce + byteArrayOf(0) + rpId.toByteArray(Charsets.UTF_8)

  fun reportPlaintext(reason: String, nonce: ByteArray): ByteArray {
    require(isValidReason(reason)) { "Invalid refusal reason" }
    require(nonce.size == NONCE_LENGTH) { "Invalid nonce length" }
    val nonceB64 = encodeBase64Url(nonce)
    return """{"v":2,"reason":"$reason","nonce":"$nonceB64"}""".toByteArray(Charsets.UTF_8)
  }

  /**
   * Seals the refusal payload to the request's 32-byte X25519 `epk` using a fresh ephemeral key pair.
   * Returns `0x02 || enc (32) || ct || tag (16)`.
   */
  fun seal(
      epkRaw: ByteArray,
      nonce: ByteArray,
      rpId: String,
      reason: String,
  ): ByteArray {
    require(epkRaw.size == X25519_KEY_LENGTH) { "Invalid epk length" }
    require(nonce.size == NONCE_LENGTH) { "Invalid nonce length" }
    require(isValidReason(reason)) { "Invalid refusal reason" }
    val kp = KeyPairGenerator.getInstance("X25519").generateKeyPair()
    val spki = kp.public.encoded
    require(spki.size >= X25519_KEY_LENGTH) { "Unexpected X25519 SPKI length" }
    val enc = spki.copyOfRange(spki.size - X25519_KEY_LENGTH, spki.size)
    return sealWithEphemeral(epkRaw, nonce, rpId, reason, kp.private, enc)
  }

  /**
   * Deterministic test-only entry point for cross-platform vector verification.
   * Guarded by [BuildConfig.DEBUG] so release builds can never accept a caller-chosen ephemeral key.
   */
  @VisibleForTesting(otherwise = VisibleForTesting.NONE)
  internal fun sealForTesting(
      epkRaw: ByteArray,
      nonce: ByteArray,
      rpId: String,
      reason: String,
      ephemeralSecret: ByteArray,
  ): ByteArray {
    check(BuildConfig.DEBUG) { "Deterministic sealing is only permitted in debug/test builds" }
    require(ephemeralSecret.size == X25519_KEY_LENGTH) { "Invalid ephemeral secret length" }
    val keyFactory = KeyFactory.getInstance("X25519")
    val ephemeralPriv =
        keyFactory.generatePrivate(PKCS8EncodedKeySpec(X25519_PKCS8_PREFIX + ephemeralSecret))
    val basePub =
        keyFactory.generatePublic(X509EncodedKeySpec(X25519_SPKI_PREFIX + X25519_BASEPOINT))
    val enc = x25519Agreement(ephemeralPriv, basePub)
    return sealWithEphemeral(epkRaw, nonce, rpId, reason, ephemeralPriv, enc)
  }

  private fun sealWithEphemeral(
      epkRaw: ByteArray,
      nonce: ByteArray,
      rpId: String,
      reason: String,
      ephemeralPriv: PrivateKey,
      enc: ByteArray,
  ): ByteArray {
    require(epkRaw.size == X25519_KEY_LENGTH) { "Invalid epk length" }
    require(nonce.size == NONCE_LENGTH) { "Invalid nonce length" }
    require(isValidReason(reason)) { "Invalid refusal reason" }

    val keyFactory = KeyFactory.getInstance("X25519")
    val recipientPub = keyFactory.generatePublic(X509EncodedKeySpec(X25519_SPKI_PREFIX + epkRaw))

    val dh = x25519Agreement(ephemeralPriv, recipientPub)
    require(dh.size == X25519_KEY_LENGTH && dh.any { it != 0.toByte() }) {
      "All-zero X25519 shared secret"
    }

    val kemContext = enc + epkRaw
    val eaePrk = labeledExtract(KEM_SUITE_ID, ByteArray(0), "eae_prk", dh)
    val sharedSecret = labeledExpand(KEM_SUITE_ID, eaePrk, "shared_secret", kemContext, 32)

    val pskIdHash = labeledExtract(HPKE_SUITE_ID, ByteArray(0), "psk_id_hash", ByteArray(0))
    val infoHash = labeledExtract(HPKE_SUITE_ID, ByteArray(0), "info_hash", REPORT_HPKE_INFO)
    val keyScheduleContext = byteArrayOf(0x00) + pskIdHash + infoHash
    val secret = labeledExtract(HPKE_SUITE_ID, sharedSecret, "secret", ByteArray(0))
    val key = labeledExpand(HPKE_SUITE_ID, secret, "key", keyScheduleContext, 32)
    val baseNonce = labeledExpand(HPKE_SUITE_ID, secret, "base_nonce", keyScheduleContext, 12)

    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(
        Cipher.ENCRYPT_MODE,
        SecretKeySpec(key, "AES"),
        GCMParameterSpec(GCM_TAG_BITS, baseNonce),
    )
    cipher.updateAAD(reportAad(nonce, rpId))
    val ct = cipher.doFinal(reportPlaintext(reason, nonce))

    return byteArrayOf(VERSION) + enc + ct
  }

  /**
   * Seals the fixed-size `passkeyReady` hint payload under a key derived from the 32-byte
   * relay `secret` using RFC 5869 HKDF-SHA256 + AES-256-GCM with a fresh random 12-byte GCM nonce.
   * Returns `0x01 || nonce (12) || ciphertext (2) || tag (16)` (always 31 bytes).
   */
  fun sealPasskeyReadyHint(
      secretRaw: ByteArray,
      passkeyReady: Boolean,
  ): ByteArray {
    val nonce = ByteArray(HINT_GCM_NONCE_LENGTH).also { SecureRandom().nextBytes(it) }
    return sealPasskeyReadyHintWithNonce(secretRaw, passkeyReady, nonce)
  }

  /**
   * Deterministic test-only entry point for cross-platform vector verification.
   * Guarded by [BuildConfig.DEBUG] so release builds can never accept a caller-chosen GCM nonce.
   */
  @VisibleForTesting(otherwise = VisibleForTesting.NONE)
  internal fun sealPasskeyReadyHintForTesting(
      secretRaw: ByteArray,
      passkeyReady: Boolean,
      gcmNonce: ByteArray,
  ): ByteArray {
    check(BuildConfig.DEBUG) { "Deterministic sealing is only permitted in debug/test builds" }
    require(gcmNonce.size == HINT_GCM_NONCE_LENGTH) { "Invalid GCM nonce length" }
    return sealPasskeyReadyHintWithNonce(secretRaw, passkeyReady, gcmNonce)
  }

  private fun sealPasskeyReadyHintWithNonce(
      secretRaw: ByteArray,
      passkeyReady: Boolean,
      nonce: ByteArray,
  ): ByteArray {
    require(secretRaw.size == HINT_SECRET_LENGTH) { "Invalid secret length" }
    require(nonce.size == HINT_GCM_NONCE_LENGTH) { "Invalid GCM nonce length" }
    // RFC 5869 HKDF-SHA256 with empty salt and 32-byte output (single HMAC block).
    val prk = hmacSha256(ByteArray(0), secretRaw)
    val key = hmacSha256(prk, HINT_KEY_INFO + byteArrayOf(0x01))

    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(
        Cipher.ENCRYPT_MODE,
        SecretKeySpec(key, "AES"),
        GCMParameterSpec(GCM_TAG_BITS, nonce),
    )
    cipher.updateAAD(HINT_AAD)
    val plaintext = byteArrayOf(HINT_VERSION, if (passkeyReady) 0x01 else 0x00)
    val ct = cipher.doFinal(plaintext)
    val out = byteArrayOf(HINT_VERSION) + nonce + ct
    require(out.size == HINT_BODY_LENGTH) { "Unexpected hint body length" }
    return out
  }

  private fun x25519Agreement(privateKey: PrivateKey, publicKey: java.security.PublicKey): ByteArray {
    val agreement = KeyAgreement.getInstance("X25519")
    agreement.init(privateKey)
    agreement.doPhase(publicKey, true)
    return agreement.generateSecret()
  }

  private fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
    val mac = Mac.getInstance("HmacSHA256")
    val effectiveKey = if (key.isEmpty()) ByteArray(32) else key
    mac.init(SecretKeySpec(effectiveKey, "HmacSHA256"))
    return mac.doFinal(data)
  }

  private fun labeledExtract(
      suiteId: ByteArray,
      salt: ByteArray,
      label: String,
      ikm: ByteArray,
  ): ByteArray {
    val labeledIkm = HPKE_V1 + suiteId + label.toByteArray(Charsets.US_ASCII) + ikm
    return hmacSha256(salt, labeledIkm)
  }

  private fun labeledExpand(
      suiteId: ByteArray,
      prk: ByteArray,
      label: String,
      info: ByteArray,
      length: Int,
  ): ByteArray {
    val lenBytes = byteArrayOf(((length shr 8) and 0xff).toByte(), (length and 0xff).toByte())
    val labeledInfo = lenBytes + HPKE_V1 + suiteId + label.toByteArray(Charsets.US_ASCII) + info
    var out = ByteArray(0)
    var t = ByteArray(0)
    var counter = 1
    while (out.size < length) {
      t = hmacSha256(prk, t + labeledInfo + byteArrayOf(counter.toByte()))
      out += t
      counter++
    }
    return out.copyOf(length)
  }

  fun encodeBase64Url(input: ByteArray): String {
    val sb = StringBuilder((input.size * 4 + 2) / 3)
    var i = 0
    while (i < input.size) {
      val b0 = input[i].toInt() and 0xff
      val has1 = i + 1 < input.size
      val has2 = i + 2 < input.size
      val b1 = if (has1) input[i + 1].toInt() and 0xff else 0
      val b2 = if (has2) input[i + 2].toInt() and 0xff else 0
      sb.append(BASE64URL_ALPHABET[b0 shr 2])
      sb.append(BASE64URL_ALPHABET[((b0 and 0x03) shl 4) or (b1 shr 4)])
      if (has1) sb.append(BASE64URL_ALPHABET[((b1 and 0x0f) shl 2) or (b2 shr 6)])
      if (has2) sb.append(BASE64URL_ALPHABET[b2 and 0x3f])
      i += 3
    }
    return sb.toString()
  }
}
