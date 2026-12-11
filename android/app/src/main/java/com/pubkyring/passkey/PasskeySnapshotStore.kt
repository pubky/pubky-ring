package to.pubkyring.passkey

import android.content.Context
import java.io.File
import org.json.JSONArray
import org.json.JSONObject

/**
 * Non-secret snapshot written by Ring's JS (src/passkey/snapshot.ts), so the provider
 * service can list pubkys without starting React Native.
 */
class PasskeySnapshotStore(context: Context) {
  data class Identity(val pubky: String, val name: String)

  private val file = File(context.noBackupFilesDir, "passkey_snapshot.json")

  fun write(json: String) {
    synchronized(lock) {
      JSONObject(json)
      writeAtomic(json)
    }
  }

  fun identities(): List<Identity> =
      synchronized(lock) {
        try {
          val identities = JSONObject(file.readText()).optJSONArray("identities")
          (0 until (identities?.length() ?: 0)).mapNotNull { index ->
            val identity = identities!!.optJSONObject(index) ?: return@mapNotNull null
            val pubky = identity.optString("pubky")
            if (pubky.isEmpty()) null else Identity(pubky, identity.optString("name"))
          }
        } catch (e: Exception) {
          emptyList()
        }
      }

  fun knownRpIds(): List<String> =
      synchronized(lock) {
        try {
          val known = JSONObject(file.readText()).optJSONArray("knownRpIds")
          (0 until (known?.length() ?: 0)).mapNotNull { index ->
            val rpId = known!!.optString(index)
            if (rpId.isEmpty()) null else rpId
          }
        } catch (e: Exception) {
          emptyList()
        }
      }

  fun hasIdentity(pubky: String): Boolean {
    val canonical = canonicalPubky(pubky)
    if (canonical.isEmpty()) return false
    return identities().any { it.pubky == canonical }
  }

  fun removeIdentity(pubky: String) {
    val canonical = canonicalPubky(pubky)
    if (canonical.isEmpty()) return
    val prefixed = "pk:$canonical"
    synchronized(lock) {
      if (!file.exists()) return
      try {
        val root = JSONObject(file.readText())
        val existing = root.optJSONArray("identities") ?: return
        val filtered = JSONArray()
        for (index in 0 until existing.length()) {
          val entry = existing.optJSONObject(index) ?: continue
          val entryPubky = entry.optString("pubky")
          val entryStoreKey = entry.optString("storeKey")
          if (entryPubky == canonical ||
              entryStoreKey == pubky ||
              entryStoreKey == canonical ||
              entryStoreKey == prefixed) {
            continue
          }
          filtered.put(entry)
        }
        root.put("identities", filtered)
        writeAtomic(root.toString())
      } catch (e: Exception) {
        // Leave unreadable file cleanup to clearIdentities / next writeSnapshot.
      }
    }
  }

  fun clearIdentities() {
    synchronized(lock) {
      if (!file.exists()) return
      try {
        val root = JSONObject(file.readText())
        root.put("identities", JSONArray())
        writeAtomic(root.toString())
      } catch (e: Exception) {
        file.delete()
      }
    }
  }

  private fun writeAtomic(json: String) {
    val temp = File(file.parentFile, "${file.name}.tmp")
    temp.writeText(json)
    if (!temp.renameTo(file)) {
      file.writeText(json)
      temp.delete()
    }
  }

  companion object {
    private val lock = Any()

    fun canonicalPubky(pubky: String): String = pubky.removePrefix("pk:")
  }
}
