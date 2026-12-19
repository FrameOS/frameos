/* Bluetooth keyboards and mice on a Linux frame, through BlueZ: fos_bluez.h
 * says what and why. */
#include "fos_bluez.h"

#include <ctype.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>

/* ------------------------------------------------------------ what is pure */

int fos_bluez_kinds(const fos_bluez_device_t *device)
{
    int kinds = 0;
    /* Class of Device: major class 5 is a peripheral; the minor class's top
     * bits say keyboard (01), pointing device (10) or both (11), its next
     * four the kind (5 a digitizer tablet, 7 a pen: they point). */
    uint32_t cod = device->device_class;
    if (((cod >> 8) & 0x1f) == 0x05) {
        uint32_t minor = (cod >> 6) & 0x03;
        uint32_t sub = (cod >> 2) & 0x0f;
        if (minor & 1) kinds |= FOS_BLUEZ_KEYBOARD;
        if ((minor & 2) || sub == 5 || sub == 7) kinds |= FOS_BLUEZ_MOUSE;
        kinds |= FOS_BLUEZ_INPUT;
    }
    /* GAP Appearance: category 0x0f is the human interface device, 0x03c0 to
     * 0x03ff; 1 a keyboard, 2 a mouse, 5 a tablet, 7 a pen, 9 a touchpad. */
    uint16_t appearance = device->appearance;
    if ((appearance >> 6) == 0x0f) {
        uint16_t sub = appearance & 0x3f;
        if (sub == 1) kinds |= FOS_BLUEZ_KEYBOARD;
        if (sub == 2 || sub == 5 || sub == 7 || sub == 9) kinds |= FOS_BLUEZ_MOUSE;
        kinds |= FOS_BLUEZ_INPUT;
    }
    /* BlueZ's own word for either. */
    const char *icon = device->icon;
    if (strcmp(icon, "input-keyboard") == 0) kinds |= FOS_BLUEZ_KEYBOARD | FOS_BLUEZ_INPUT;
    else if (strcmp(icon, "input-mouse") == 0 || strcmp(icon, "input-tablet") == 0)
        kinds |= FOS_BLUEZ_MOUSE | FOS_BLUEZ_INPUT;
    else if (strncmp(icon, "input-", 6) == 0) kinds |= FOS_BLUEZ_INPUT;
    if (device->hid_service) kinds |= FOS_BLUEZ_INPUT;
    return kinds;
}

bool fos_bluez_address_ok(const char *address)
{
    if (!address) return false;
    for (int i = 0; i < 17; i++) {
        char c = address[i];
        if (i % 3 == 2) {
            if (c != ':') return false;
        } else if (!isxdigit((unsigned char)c)) {
            return false;
        }
    }
    return address[17] == '\0';
}

/* ------------------------------------------------------------ sd-bus, loaded */

typedef struct sd_bus sd_bus;
typedef struct sd_bus_message sd_bus_message;
typedef struct sd_bus_slot sd_bus_slot;
typedef struct {
    const char *name;
    const char *message;
    int _need_free;
} sd_bus_error;
typedef int (*sd_bus_message_handler_t)(sd_bus_message *m, void *userdata, sd_bus_error *ret_error);

static struct {
    int (*open_system)(sd_bus **ret);
    sd_bus *(*flush_close_unref)(sd_bus *bus);
    int (*call_method)(sd_bus *bus, const char *destination, const char *path, const char *interface,
                       const char *member, sd_bus_error *ret_error, sd_bus_message **reply, const char *types, ...);
    int (*new_method_call)(sd_bus *bus, sd_bus_message **m, const char *destination, const char *path,
                           const char *interface, const char *member);
    int (*call_async)(sd_bus *bus, sd_bus_slot **slot, sd_bus_message *m, sd_bus_message_handler_t callback,
                      void *userdata, uint64_t usec);
    sd_bus_message *(*message_unref)(sd_bus_message *m);
    int (*enter_container)(sd_bus_message *m, char type, const char *contents);
    int (*exit_container)(sd_bus_message *m);
    int (*read_basic)(sd_bus_message *m, char type, void *p);
    int (*peek_type)(sd_bus_message *m, char *type, const char **contents);
    int (*skip)(sd_bus_message *m, const char *types);
    int (*rewind)(sd_bus_message *m, int complete);
    int (*set_property)(sd_bus *bus, const char *destination, const char *path, const char *interface,
                        const char *member, sd_bus_error *ret_error, const char *type, ...);
    void (*error_free)(sd_bus_error *e);
    int (*process)(sd_bus *bus, sd_bus_message **r);
    int (*wait)(sd_bus *bus, uint64_t timeout_usec);
    const sd_bus_error *(*get_error)(sd_bus_message *m);
} S;

#define PATH_MAX_LEN 96
#define PAIR_TIMEOUT_US (60ULL * 1000000ULL)
#define CONNECT_TIMEOUT_US (30ULL * 1000000ULL)

static struct {
    void *library;
    bool loaded;
    sd_bus *bus;
    char error[FOS_BLUEZ_NOTE_MAX];
    char adapter[PATH_MAX_LEN]; /* the adapter's object path, as last read */
    /* The pairing under way: 1 paired asked, 2 connect asked. */
    int step;
    char pairing[FOS_BLUEZ_ADDRESS_LEN];
    char pairing_path[PATH_MAX_LEN];
    int result; /* how the last one ended, until asked */
    char note[FOS_BLUEZ_NOTE_MAX];
    bool ended; /* one ended in this pump */
} B;

static void set_error(const char *format, ...)
{
    va_list args;
    va_start(args, format);
    vsnprintf(B.error, sizeof(B.error), format, args);
    va_end(args);
}

/* A D-Bus error's words, for the page's note and the log. */
static void note_bus_error(const sd_bus_error *error, int r)
{
    if (error && error->message && error->message[0]) set_error("%s", error->message);
    else if (error && error->name) set_error("%s", error->name);
    else set_error("%s", strerror(r < 0 ? -r : r));
}

static bool load(void)
{
    if (B.loaded) return true;
    if (!B.library) B.library = dlopen("libsystemd.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!B.library) {
        set_error("no libsystemd.so.0");
        return false;
    }
#define SYM(field, name)                                         \
    do {                                                         \
        *(void **)(&S.field) = dlsym(B.library, name);           \
        if (!S.field) {                                          \
            set_error("libsystemd.so.0 has no %s", name);        \
            return false;                                        \
        }                                                        \
    } while (0)
    SYM(open_system, "sd_bus_open_system");
    SYM(flush_close_unref, "sd_bus_flush_close_unref");
    SYM(call_method, "sd_bus_call_method");
    SYM(new_method_call, "sd_bus_message_new_method_call");
    SYM(call_async, "sd_bus_call_async");
    SYM(message_unref, "sd_bus_message_unref");
    SYM(enter_container, "sd_bus_message_enter_container");
    SYM(exit_container, "sd_bus_message_exit_container");
    SYM(read_basic, "sd_bus_message_read_basic");
    SYM(peek_type, "sd_bus_message_peek_type");
    SYM(skip, "sd_bus_message_skip");
    SYM(rewind, "sd_bus_message_rewind");
    SYM(set_property, "sd_bus_set_property");
    SYM(error_free, "sd_bus_error_free");
    SYM(process, "sd_bus_process");
    SYM(wait, "sd_bus_wait");
    SYM(get_error, "sd_bus_message_get_error");
#undef SYM
    B.loaded = true;
    return true;
}

static void pairing_ends(int result, const char *note);

int fos_bluez_open(void)
{
    if (B.bus) return 0;
    if (!load()) return -ENOENT;
    int r = S.open_system(&B.bus);
    if (r < 0) {
        B.bus = NULL;
        set_error("the system bus: %s", strerror(-r));
        return r;
    }
    return 0;
}

void fos_bluez_close(void)
{
    if (B.step) pairing_ends(-1, "Bluetooth went away");
    if (B.bus) S.flush_close_unref(B.bus);
    B.bus = NULL;
    B.adapter[0] = '\0';
}

/* The bus broke (the daemon restarted): dropped, to be opened again. */
static int bus_lost(int r)
{
    set_error("the system bus: %s", strerror(-r));
    fos_bluez_close();
    return r;
}

const char *fos_bluez_error(void) { return B.error; }

/* --------------------------------------------------------------- reading */

/* `text` into `out`, cut at a whole UTF-8 character. */
static void copy_text(char *out, size_t cap, const char *text)
{
    size_t n = text ? strlen(text) : 0;
    if (n >= cap) {
        n = cap - 1;
        while (n > 0 && ((unsigned char)text[n] & 0xc0) == 0x80) n--;
    }
    if (n) memcpy(out, text, n);
    out[n] = '\0';
}

typedef int (*prop_reader)(sd_bus_message *m, const char *name, const char *contents, void *target);

static int read_text(sd_bus_message *m, const char *contents, char *out, size_t cap)
{
    if (strcmp(contents, "s") != 0) return S.skip(m, contents);
    const char *text = NULL;
    int r = S.read_basic(m, 's', &text);
    if (r > 0) copy_text(out, cap, text);
    return r;
}

static int read_flag(sd_bus_message *m, const char *contents, uint8_t *out)
{
    if (strcmp(contents, "b") != 0) return S.skip(m, contents);
    int value = 0;
    int r = S.read_basic(m, 'b', &value);
    if (r > 0) *out = value ? 1 : 0;
    return r;
}

static int adapter_property(sd_bus_message *m, const char *name, const char *contents, void *target)
{
    fos_bluez_state_t *state = target;
    if (strcmp(name, "Powered") == 0) return read_flag(m, contents, &state->powered);
    if (strcmp(name, "Discovering") == 0) return read_flag(m, contents, &state->discovering);
    if (strcmp(name, "PowerState") == 0) {
        char power[24] = "";
        int r = read_text(m, contents, power, sizeof(power));
        if (r > 0) state->blocked = strcmp(power, "off-blocked") == 0;
        return r;
    }
    return S.skip(m, contents);
}

static int device_property(sd_bus_message *m, const char *name, const char *contents, void *target)
{
    fos_bluez_device_t *device = target;
    int r;
    if (strcmp(name, "Address") == 0) return read_text(m, contents, device->address, sizeof(device->address));
    if (strcmp(name, "Name") == 0) return read_text(m, contents, device->name, sizeof(device->name));
    if (strcmp(name, "Icon") == 0) return read_text(m, contents, device->icon, sizeof(device->icon));
    if (strcmp(name, "Paired") == 0) return read_flag(m, contents, &device->paired);
    if (strcmp(name, "Trusted") == 0) return read_flag(m, contents, &device->trusted);
    if (strcmp(name, "Connected") == 0) return read_flag(m, contents, &device->connected);
    if (strcmp(name, "Class") == 0 && strcmp(contents, "u") == 0) return S.read_basic(m, 'u', &device->device_class);
    if (strcmp(name, "Appearance") == 0 && strcmp(contents, "q") == 0) return S.read_basic(m, 'q', &device->appearance);
    if (strcmp(name, "RSSI") == 0 && strcmp(contents, "n") == 0) {
        r = S.read_basic(m, 'n', &device->rssi);
        if (r > 0) device->heard = 1;
        return r;
    }
    if (strcmp(name, "UUIDs") == 0 && strcmp(contents, "as") == 0) {
        if ((r = S.enter_container(m, 'a', "s")) < 0) return r;
        const char *uuid = NULL;
        while ((r = S.read_basic(m, 's', &uuid)) > 0) {
            if (strncasecmp(uuid, "00001124-", 9) == 0 || strncasecmp(uuid, "00001812-", 9) == 0)
                device->hid_service = 1;
        }
        if (r < 0) return r;
        return S.exit_container(m);
    }
    return S.skip(m, contents);
}

/* An a{sv} of properties, each handed to `reader` inside its variant. */
static int read_properties(sd_bus_message *m, prop_reader reader, void *target)
{
    int r = S.enter_container(m, 'a', "{sv}");
    if (r < 0) return r;
    while ((r = S.enter_container(m, 'e', "sv")) > 0) {
        const char *name = NULL;
        const char *contents = NULL;
        char type = 0;
        if ((r = S.read_basic(m, 's', &name)) < 0) return r;
        if ((r = S.peek_type(m, &type, &contents)) < 0) return r;
        if (type != 'v' || !contents) return -EBADMSG;
        if ((r = S.enter_container(m, 'v', contents)) < 0) return r;
        if ((r = reader(m, name, contents, target)) < 0) return r;
        if ((r = S.exit_container(m)) < 0) return r;
        if ((r = S.exit_container(m)) < 0) return r;
    }
    if (r < 0) return r;
    return S.exit_container(m);
}

/* A device of `adapter`: its path is the adapter's and one more part. */
static bool under(const char *path, const char *adapter)
{
    size_t n = strlen(adapter);
    return n && strncmp(path, adapter, n) == 0 && path[n] == '/' && !strchr(path + n + 1, '/');
}

/* A device read, kept when it is the page's: an input device or a paired
 * one (a crowded room has hundreds of others). With no room left a paired
 * one takes the place of the last one that is not. */
static void keep_device(fos_bluez_state_t *state, const fos_bluez_device_t *device)
{
    if (!fos_bluez_address_ok(device->address)) return;
    if (!device->paired && !fos_bluez_kinds(device)) return;
    if (state->count < FOS_BLUEZ_DEVICES_MAX) {
        state->devices[state->count++] = *device;
        return;
    }
    if (!device->paired) return;
    for (int i = state->count - 1; i >= 0; i--) {
        if (!state->devices[i].paired) {
            state->devices[i] = *device;
            return;
        }
    }
}

/* GetManagedObjects' answer, a{oa{sa{sv}}}. With `state` NULL, the first
 * adapter's path (the least: hci0) into B.adapter; else that adapter's
 * properties and devices into `state`. */
static int walk_objects(sd_bus_message *m, fos_bluez_state_t *state)
{
    int r = S.enter_container(m, 'a', "{oa{sa{sv}}}");
    if (r < 0) return r;
    while ((r = S.enter_container(m, 'e', "oa{sa{sv}}")) > 0) {
        const char *path = NULL;
        if ((r = S.read_basic(m, 'o', &path)) < 0) return r;
        if ((r = S.enter_container(m, 'a', "{sa{sv}}")) < 0) return r;
        while ((r = S.enter_container(m, 'e', "sa{sv}")) > 0) {
            const char *interface = NULL;
            if ((r = S.read_basic(m, 's', &interface)) < 0) return r;
            bool adapter = strcmp(interface, "org.bluez.Adapter1") == 0;
            if (!state) {
                if (adapter && strlen(path) < sizeof(B.adapter) &&
                    (!B.adapter[0] || strcmp(path, B.adapter) < 0))
                    copy_text(B.adapter, sizeof(B.adapter), path);
                r = S.skip(m, "a{sv}");
            } else if (adapter && strcmp(path, B.adapter) == 0) {
                state->adapter = 1;
                r = read_properties(m, adapter_property, state);
            } else if (strcmp(interface, "org.bluez.Device1") == 0 && under(path, B.adapter)) {
                fos_bluez_device_t device;
                memset(&device, 0, sizeof(device));
                r = read_properties(m, device_property, &device);
                if (r >= 0) keep_device(state, &device);
            } else {
                r = S.skip(m, "a{sv}");
            }
            if (r < 0) return r;
            if ((r = S.exit_container(m)) < 0) return r;
        }
        if (r < 0) return r;
        if ((r = S.exit_container(m)) < 0) return r;
        if ((r = S.exit_container(m)) < 0) return r;
    }
    if (r < 0) return r;
    return S.exit_container(m);
}

static int managed_objects(sd_bus_message **reply)
{
    sd_bus_error error = {0};
    int r = S.call_method(B.bus, "org.bluez", "/", "org.freedesktop.DBus.ObjectManager", "GetManagedObjects", &error,
                          reply, "");
    if (r < 0) {
        /* No BlueZ on the bus is no Bluetooth, not a broken bus. */
        bool absent = error.name && (strcmp(error.name, "org.freedesktop.DBus.Error.ServiceUnknown") == 0 ||
                                     strcmp(error.name, "org.freedesktop.DBus.Error.NameHasNoOwner") == 0);
        note_bus_error(&error, r);
        S.error_free(&error);
        if (absent) return 0;
        if (r == -ECONNRESET || r == -ENOTCONN || r == -EPIPE) return bus_lost(r);
        return r;
    }
    S.error_free(&error);
    return 1;
}

int fos_bluez_read(fos_bluez_state_t *out)
{
    memset(out, 0, offsetof(fos_bluez_state_t, devices));
    int r = fos_bluez_open();
    if (r < 0) return r;
    sd_bus_message *reply = NULL;
    if ((r = managed_objects(&reply)) <= 0) {
        B.adapter[0] = '\0';
        return r;
    }
    /* Two walks of one answer: the first finds the adapter, the second
     * reads it and its devices, which may come before it. */
    B.adapter[0] = '\0';
    r = walk_objects(reply, NULL);
    if (r >= 0 && B.adapter[0]) {
        r = S.rewind(reply, 1);
        if (r >= 0) r = walk_objects(reply, out);
    }
    S.message_unref(reply);
    if (r < 0) {
        set_error("BlueZ's objects: %s", strerror(-r));
        return r;
    }
    return 0;
}

/* -------------------------------------------------------------- asking */

static int device_path(const char *address, char *out, size_t cap)
{
    if (!fos_bluez_address_ok(address)) return -EINVAL;
    if (!B.adapter[0]) {
        fos_bluez_state_t state;
        int r = fos_bluez_read(&state);
        if (r < 0) return r;
        if (!B.adapter[0]) return -ENODEV;
    }
    int n = snprintf(out, cap, "%s/dev_", B.adapter);
    if (n < 0 || (size_t)n + 18 > cap) return -ENAMETOOLONG;
    for (int i = 0; i < 17; i++) out[n + i] = address[i] == ':' ? '_' : (char)toupper((unsigned char)address[i]);
    out[n + 17] = '\0';
    return 0;
}

/* rfkill's soft block on every Bluetooth radio taken off: /dev/rfkill's
 * RFKILL_OP_CHANGE_ALL, the v1 event of eight bytes. Root's alone. */
const char *fos_bluez_rfkill_path = "/dev/rfkill";

static int rfkill_unblock(void)
{
    struct __attribute__((packed)) {
        uint32_t idx;
        uint8_t type, op, soft, hard;
    } event = {0, 2 /* RFKILL_TYPE_BLUETOOTH */, 3 /* RFKILL_OP_CHANGE_ALL */, 0, 0};
    int fd = open(fos_bluez_rfkill_path, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return -errno;
    ssize_t n = write(fd, &event, sizeof(event));
    int r = n == (ssize_t)sizeof(event) ? 0 : -errno;
    close(fd);
    return r;
}

static bool blocked_error(const sd_bus_error *error)
{
    return (error->name && strstr(error->name, "Blocked")) ||
           (error->message && (strstr(error->message, "rfkill") || strstr(error->message, "Blocked")));
}

static void sleep_ms(long ms)
{
    struct timespec wait = {ms / 1000, (ms % 1000) * 1000000L};
    nanosleep(&wait, NULL);
}

int fos_bluez_set_powered(bool on)
{
    int r = fos_bluez_open();
    if (r < 0) return r;
    if (!B.adapter[0]) {
        fos_bluez_state_t state;
        if ((r = fos_bluez_read(&state)) < 0) return r;
        if (!B.adapter[0]) {
            set_error("no Bluetooth adapter");
            return -ENODEV;
        }
    }
    bool unblocked = false;
    for (int attempt = 0; attempt < 12; attempt++) {
        sd_bus_error error = {0};
        r = S.set_property(B.bus, "org.bluez", B.adapter, "org.bluez.Adapter1", "Powered", &error, "b", on ? 1 : 0);
        if (r >= 0) {
            S.error_free(&error);
            return 0;
        }
        bool blocked = on && blocked_error(&error);
        note_bus_error(&error, r);
        S.error_free(&error);
        if (!blocked) return r;
        if (!unblocked) {
            int u = rfkill_unblock();
            if (u < 0) {
                set_error("Bluetooth is blocked (rfkill), and %s", strerror(-u));
                return r;
            }
            unblocked = true;
        }
        /* BlueZ hears the unblock a moment later. */
        sleep_ms(150);
    }
    return r;
}

int fos_bluez_discover(bool on)
{
    int r = fos_bluez_open();
    if (r < 0) return r;
    if (!B.adapter[0]) return -ENODEV;
    sd_bus_error error = {0};
    if (on) {
        /* Both radios: a keyboard from before Bluetooth LE answers an
         * inquiry, a newer one advertises. */
        r = S.call_method(B.bus, "org.bluez", B.adapter, "org.bluez.Adapter1", "SetDiscoveryFilter", &error, NULL,
                          "a{sv}", 1, "Transport", "s", "auto");
        S.error_free(&error);
        r = S.call_method(B.bus, "org.bluez", B.adapter, "org.bluez.Adapter1", "StartDiscovery", &error, NULL, "");
        if (r < 0 && error.name && strcmp(error.name, "org.bluez.Error.InProgress") == 0) r = 0;
    } else {
        r = S.call_method(B.bus, "org.bluez", B.adapter, "org.bluez.Adapter1", "StopDiscovery", &error, NULL, "");
        /* Not discovering is what was asked. */
        if (r < 0 && error.name && strncmp(error.name, "org.bluez.Error.", 16) == 0) r = 0;
    }
    if (r < 0) note_bus_error(&error, r);
    S.error_free(&error);
    return r < 0 ? r : 0;
}

int fos_bluez_forget(const char *address)
{
    int r = fos_bluez_open();
    if (r < 0) return r;
    char path[PATH_MAX_LEN];
    if ((r = device_path(address, path, sizeof(path))) < 0) return r;
    sd_bus_error error = {0};
    r = S.call_method(B.bus, "org.bluez", B.adapter, "org.bluez.Adapter1", "RemoveDevice", &error, NULL, "o", path);
    if (r < 0) note_bus_error(&error, r);
    S.error_free(&error);
    return r < 0 ? r : 0;
}

/* -------------------------------------------------------------- pairing */

static void pairing_ends(int result, const char *note)
{
    B.step = 0;
    B.pairing[0] = '\0';
    B.pairing_path[0] = '\0';
    B.result = result;
    copy_text(B.note, sizeof(B.note), note ? note : "");
    B.ended = true;
}

static const char *reply_failure(sd_bus_message *m)
{
    const sd_bus_error *error = S.get_error(m);
    if (!error || !error->name) return NULL;
    return error->message && error->message[0] ? error->message : error->name;
}

static int ask_async(const char *member, sd_bus_message_handler_t callback, uint64_t timeout_us)
{
    sd_bus_message *m = NULL;
    int r = S.new_method_call(B.bus, &m, "org.bluez", B.pairing_path, "org.bluez.Device1", member);
    if (r >= 0) r = S.call_async(B.bus, NULL, m, callback, NULL, timeout_us);
    if (m) S.message_unref(m);
    return r;
}

static int connected(sd_bus_message *m, void *userdata, sd_bus_error *ret_error)
{
    (void)userdata;
    (void)ret_error;
    if (B.step != 2) return 0;
    /* Paired and trusted: a keyboard that did not take the connection now
     * connects when it next wakes, which BlueZ accepts. */
    const char *failure = reply_failure(m);
    pairing_ends(1, failure ? failure : "");
    return 0;
}

static int paired(sd_bus_message *m, void *userdata, sd_bus_error *ret_error)
{
    (void)userdata;
    (void)ret_error;
    if (B.step != 1) return 0;
    const sd_bus_error *error = S.get_error(m);
    if (error && error->name && strcmp(error->name, "org.bluez.Error.AlreadyExists") != 0) {
        pairing_ends(-1, reply_failure(m));
        return 0;
    }
    /* Trusted, so BlueZ lets it in when it connects again by itself (a
     * keyboard that slept), with no agent to ask. */
    sd_bus_error trust = {0};
    int r = S.set_property(B.bus, "org.bluez", B.pairing_path, "org.bluez.Device1", "Trusted", &trust, "b", 1);
    S.error_free(&trust);
    if (r >= 0) r = ask_async("Connect", connected, CONNECT_TIMEOUT_US);
    if (r < 0) pairing_ends(1, "");
    else B.step = 2;
    return 0;
}

int fos_bluez_pair(const char *address)
{
    if (B.step) return -EBUSY;
    int r = fos_bluez_open();
    if (r < 0) return r;
    char path[PATH_MAX_LEN];
    if ((r = device_path(address, path, sizeof(path))) < 0) return r;
    copy_text(B.pairing_path, sizeof(B.pairing_path), path);
    for (int i = 0; i < 17; i++) B.pairing[i] = (char)toupper((unsigned char)address[i]);
    B.pairing[17] = '\0';
    B.step = 1;
    if ((r = ask_async("Pair", paired, PAIR_TIMEOUT_US)) < 0) {
        set_error("Pair: %s", strerror(-r));
        B.step = 0;
        B.pairing[0] = '\0';
        B.pairing_path[0] = '\0';
    }
    return r < 0 ? r : 0;
}

const char *fos_bluez_pairing(void) { return B.pairing; }

int fos_bluez_pair_result(char *note, size_t cap)
{
    int result = B.result;
    if (note && cap) copy_text(note, cap, result ? B.note : "");
    B.result = 0;
    return result;
}

int fos_bluez_pump(uint64_t wait_us)
{
    if (!B.bus) return -ENOTCONN;
    B.ended = false;
    int r;
    while ((r = S.process(B.bus, NULL)) > 0) {
    }
    if (r < 0) return bus_lost(r);
    if (!B.ended && wait_us) {
        r = S.wait(B.bus, wait_us);
        if (r < 0 && r != -EINTR) return bus_lost(r);
        while ((r = S.process(B.bus, NULL)) > 0) {
        }
        if (r < 0) return bus_lost(r);
    }
    return B.ended ? 1 : 0;
}
