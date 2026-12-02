package to.pubkyring.passkey

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * Per-(rpId, pubky) ES256 "ceremony keys" in the Android Keystore. They only complete the
 * WebAuthn ceremony; the Pubky grant signed with the pubky key is the real credential.
 */
object CeremonyKeyStore {
  private const val PROVIDER = "AndroidKeyStore"
  private const val ALIAS_PREFIX = "pubky-passkey-"
  private const val PREFS_NAME = "pubky_passkey_ceremony_aliases"
  private const val PUBKY_PREFIX = "pubky:"
  private val lock = Any()

  private fun alias(credentialId: ByteArray) = ALIAS_PREFIX + PubkyWebAuthn.encodeBase64Url(credentialId)

  private fun privateKey(credentialId: ByteArray): PrivateKey {
    val keyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }
    val alias = alias(credentialId)
    (keyStore.getKey(alias, null) as? PrivateKey)?.let {
      return it
    }
    val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, PROVIDER)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      try {
        generator.initialize(keySpecBuilder(alias).setIsStrongBoxBacked(true).build())
        return generator.generateKeyPair().private
      } catch (_: Exception) {
        // Fall back to regular TEE/Android Keystore when StrongBox is unavailable.
      }
    }
    generator.initialize(keySpecBuilder(alias).build())
    return generator.generateKeyPair().private
  }

  private fun keySpecBuilder(alias: String): KeyGenParameterSpec.Builder =
      KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
          .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
          .setDigests(KeyProperties.DIGEST_SHA256)

  private fun recordAlias(context: Context, pubky: String, alias: String) {
    val canonical = PasskeySnapshotStore.canonicalPubky(pubky)
    if (canonical.isEmpty()) return
    synchronized(lock) {
      val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val key = "$PUBKY_PREFIX$canonical"
      val updated = (prefs.getStringSet(key, null) ?: emptySet()).toMutableSet()
      if (updated.add(alias)) {
        prefs.edit().putStringSet(key, updated).apply()
      }
    }
  }

  /** DER-encoded ECDSA P-256 signature over authenticatorData || clientDataHash. */
  fun sign(
      context: Context,
      pubky: String,
      credentialId: ByteArray,
      authenticatorData: ByteArray,
      clientDataHash: ByteArray,
  ): ByteArray {
    recordAlias(context, pubky, alias(credentialId))
    return sign(credentialId, authenticatorData, clientDataHash)
  }

  /** DER-encoded ECDSA P-256 signature over authenticatorData || clientDataHash. */
  fun sign(credentialId: ByteArray, authenticatorData: ByteArray, clientDataHash: ByteArray): ByteArray =
      Signature.getInstance("SHA256withECDSA").run {
        initSign(privateKey(credentialId))
        update(authenticatorData)
        update(clientDataHash)
        sign()
      }

  /** Deletes all recorded and known-rpId ceremony keys associated with a deleted pubky. */
  fun deleteForPubky(context: Context, pubky: String, knownRpIds: List<String> = emptyList()) {
    val canonical = PasskeySnapshotStore.canonicalPubky(pubky)
    if (canonical.isEmpty()) return
    synchronized(lock) {
      val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val key = "$PUBKY_PREFIX$canonical"
      val aliasesToDelete = mutableSetOf<String>()
      prefs.getStringSet(key, null)?.let { aliasesToDelete.addAll(it) }
      for (rpId in knownRpIds) {
        if (rpId.isNotEmpty()) {
          aliasesToDelete.add(alias(PubkyWebAuthn.credentialId(rpId, canonical)))
        }
      }
      if (aliasesToDelete.isNotEmpty()) {
        try {
          val keyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }
          for (entryAlias in aliasesToDelete) {
            if (keyStore.containsAlias(entryAlias)) {
              keyStore.deleteEntry(entryAlias)
            }
          }
        } catch (_: Exception) {
          // Best-effort cleanup of AndroidKeyStore entries.
        }
      }
      prefs.edit().remove(key).apply()
    }
  }

  /** Deletes every Ring passkey ceremony key from AndroidKeyStore on full wipe. */
  fun deleteAll(context: Context) {
    synchronized(lock) {
      try {
        val keyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }
        val aliases = keyStore.aliases()
        val toDelete = mutableListOf<String>()
        while (aliases.hasMoreElements()) {
          val entryAlias = aliases.nextElement()
          if (entryAlias.startsWith(ALIAS_PREFIX)) {
            toDelete.add(entryAlias)
          }
        }
        for (entryAlias in toDelete) {
          keyStore.deleteEntry(entryAlias)
        }
      } catch (_: Exception) {
        // Best-effort cleanup of AndroidKeyStore entries.
      }
      context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().clear().apply()
    }
  }
}
