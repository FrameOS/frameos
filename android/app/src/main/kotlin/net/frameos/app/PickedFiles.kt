package net.frameos.app

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import java.io.ByteArrayOutputStream
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** A file the person picked, as bytes and the name to give it. */
class PickedFile(val name: String, val bytes: ByteArray)

/** A document from the system's file picker, under its own name. */
suspend fun pickedFile(context: Context, uri: Uri): PickedFile? = withContext(Dispatchers.IO) {
    val resolver = context.contentResolver
    val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) cursor.getString(0) else null
    } ?: uri.lastPathSegment?.substringAfterLast('/') ?: "file"
    val bytes = resolver.openInputStream(uri)?.use { it.readBytes() } ?: return@withContext null
    PickedFile(name, bytes)
}

private val acceptedPhotos = mapOf("image/jpeg" to "jpg", "image/png" to "png", "image/gif" to "gif", "image/webp" to "webp")

/**
 * A photo from the photo picker, as bytes both planes accept (the iOS app's
 * PickedPhoto). The library stores uploads byte for byte ("inform, don't
 * punish", docs/photos.md): a JPEG, PNG, GIF or WebP goes as it is; HEIC and
 * the formats the planes refuse go as a JPEG of the same picture. The picker
 * names no file the person knows: a time stamp keeps uploads apart.
 */
suspend fun pickedPhoto(context: Context, uri: Uri): PickedFile? = withContext(Dispatchers.IO) {
    val resolver = context.contentResolver
    val bytes = resolver.openInputStream(uri)?.use { it.readBytes() } ?: return@withContext null
    val stamp = "IMG-" + SimpleDateFormat("yyyyMMdd-HHmmss-SSS", Locale.ROOT).format(Date())
    val type = resolver.getType(uri)
    acceptedPhotos[type]?.let { return@withContext PickedFile("$stamp.$it", bytes) }
    val bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(java.nio.ByteBuffer.wrap(bytes)))
    } else {
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
    } ?: return@withContext PickedFile("$stamp.jpg", bytes)
    val out = ByteArrayOutputStream()
    bitmap.compress(Bitmap.CompressFormat.JPEG, 92, out)
    PickedFile("$stamp.jpg", out.toByteArray())
}

/** Hands [bytes] to another app (the share sheet), as a file named [name]. */
fun shareFile(context: Context, name: String, bytes: ByteArray) {
    val folder = File(context.cacheDir, "shared").apply { mkdirs() }
    // One file shared at a time: what was shared before goes.
    folder.listFiles()?.forEach { it.delete() }
    val file = File(folder, name.replace('/', '_').ifEmpty { "file" })
    file.writeBytes(bytes)
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    val type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"
    val send = Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    context.startActivity(Intent.createChooser(send, name))
}

/** Hands [text] (a link) to another app. */
fun shareText(context: Context, text: String) {
    context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), null))
}

/** [text] (a link) on the clipboard, and said so: Android 13 and later do themselves. */
fun copyText(app: AppModel, context: Context, text: String) {
    context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("link", text))
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) app.show("Copied.")
}

/** A size as a file browser says it: 512 bytes, 34 KB, 1.5 MB (the iOS app's byteWords). */
fun byteWords(bytes: Long): String = when {
    bytes < 1_000 -> "$bytes bytes"
    bytes < 1_000_000 -> "${(bytes + 500) / 1_000} KB"
    bytes < 1_000_000_000 -> String.format(Locale.ROOT, "%.1f MB", bytes / 1e6)
    else -> String.format(Locale.ROOT, "%.2f GB", bytes / 1e9)
}
