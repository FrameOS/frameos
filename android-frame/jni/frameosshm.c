// One thing Java cannot do: hand a file descriptor to another process.
// The frame's ashmem region is the app's, and the runtime (the app's child) has
// no way to inherit it — Android's process spawn closes every fd but 0/1/2 —
// so the fd goes over the abstract socket in SCM_RIGHTS, as a unix program
// would do it.
#include <jni.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/mman.h>

/** java.io.FileDescriptor's own int (`getInt$`, a libcore @hide method). */
static int fdOf(JNIEnv *env, jobject fileDescriptor) {
    jclass cls = (*env)->GetObjectClass(env, fileDescriptor);
    jmethodID get = (*env)->GetMethodID(env, cls, "getInt$", "()I");
    if (get == NULL) return -1;
    return (*env)->CallIntMethod(env, fileDescriptor, get);
}

JNIEXPORT jint JNICALL
Java_net_frameos_frame_MainActivity_sendFd(JNIEnv *env, jclass clazz,
                                               jobject sockFd, jint fd, jstring msg) {
    int sock = fdOf(env, sockFd);
    if (sock < 0) return -1;
    const char *text = msg == NULL ? "" : (*env)->GetStringUTFChars(env, msg, NULL);
    if (text == NULL) return -1;

    struct iovec iov = { .iov_base = (void *)text, .iov_len = strlen(text) };
    union {
        struct cmsghdr hdr;
        char buf[CMSG_SPACE(sizeof(int))];
    } control;
    memset(&control, 0, sizeof(control));

    struct msghdr mh;
    memset(&mh, 0, sizeof(mh));
    mh.msg_iov = &iov;
    mh.msg_iovlen = 1;
    mh.msg_control = control.buf;
    mh.msg_controllen = sizeof(control.buf);
    struct cmsghdr *c = CMSG_FIRSTHDR(&mh);
    c->cmsg_level = SOL_SOCKET;
    c->cmsg_type = SCM_RIGHTS;
    c->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(c), &fd, sizeof(int));

    ssize_t sent = sendmsg(sock, &mh, 0);
    (*env)->ReleaseStringUTFChars(env, msg, text);
    return (jint)sent;
}

/**
 * The frame's region, mapped into this process, as a direct ByteBuffer.
 * Java cannot build a channel over an ashmem fd (a MemoryFile reports size 0
 * on Android 10+, and a channel is read-only or write-only, never both), and
 * copying the region every frame costs a memcpy of megabytes per frame, so the
 * mapping is the one thing only C can do here. Read-only: the runtime writes,
 * the app only looks.
 */
JNIEXPORT jobject JNICALL
Java_net_frameos_frame_MainActivity_mapFrameRegion(JNIEnv *env, jclass clazz,
                                                       jint fd, jint length) {
    void *p = mmap(NULL, (size_t)length, PROT_READ, MAP_SHARED, fd, 0);
    if (p == MAP_FAILED) return NULL;
    return (*env)->NewDirectByteBuffer(env, p, (jlong)length);
}

/** Gives it back. Nothing may read the buffer, or a copy of it, after this. */
JNIEXPORT void JNICALL
Java_net_frameos_frame_MainActivity_unmapFrameRegion(JNIEnv *env, jclass clazz, jobject region) {
    void *p = (*env)->GetDirectBufferAddress(env, region);
    jlong length = (*env)->GetDirectBufferCapacity(env, region);
    if (p != NULL && length > 0) munmap(p, (size_t)length);
}
