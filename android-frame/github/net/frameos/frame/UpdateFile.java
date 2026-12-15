package net.frameos.frame;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

/**
 * The APK Updates downloaded, for Android's installer to read: since Android 7
 * a file is handed to another app as a content address it was granted, never
 * as a path. There is one file, whatever the address says.
 */
public final class UpdateFile extends ContentProvider {
    static final String TYPE = "application/vnd.android.package-archive";
    private static final String NAME = "frameos-frame.apk";

    static File file(Context context) {
        return new File(new File(context.getCacheDir(), "update"), NAME);
    }

    static Uri uri(Context context) {
        return Uri.parse("content://" + context.getPackageName() + ".update/" + NAME);
    }

    @Override public boolean onCreate() { return true; }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        return ParcelFileDescriptor.open(file(getContext()), ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override public String getType(Uri uri) { return TYPE; }

    @Override public Cursor query(Uri uri, String[] columns, String where, String[] args, String order) {
        MatrixCursor answer = new MatrixCursor(new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
        answer.addRow(new Object[] {NAME, file(getContext()).length()});
        return answer;
    }

    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }

    @Override public int delete(Uri uri, String where, String[] args) { throw new UnsupportedOperationException(); }

    @Override public int update(Uri uri, ContentValues values, String where, String[] args) {
        throw new UnsupportedOperationException();
    }
}
