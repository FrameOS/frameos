/*
 * Bluetooth keyboards and mice on a Linux frame, through BlueZ on the system
 * bus (docs/scene-settings.md "The frame page", docs/events.md "Input"): the
 * Pi's twin of the ESP32's main/fos_bt.c, behind the same frame page.
 *
 * BlueZ does the radio, the pairing and the bonds; the kernel makes each
 * connected keyboard or mouse an input device, which the evdev driver opens
 * as it appears (drivers/evdev). What is left for FrameOS is what the frame
 * page shows and asks: the adapter on or off, the keyboards and mice paired,
 * a minute of looking for new ones, pairing a picked one ("Just Works": no
 * agent, so BlueZ pairs as NoInputNoOutput) and forgetting one.
 *
 * sd-bus is loaded when first asked for (libsystemd.so.0, dlopen), so the
 * runtime links nothing new and a host without systemd or BlueZ (an Android
 * frame, a container) only answers that there is no Bluetooth. The bus is
 * one thread's: frameos/bluetooth_linux.nim calls everything below from its
 * worker, and nothing else does. The discovery BlueZ runs for the frame lasts
 * as long as that connection.
 *
 * fos_bluez_kinds and fos_bluez_address_ok are pure, for a test.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FOS_BLUEZ_DEVICES_MAX 64
#define FOS_BLUEZ_NAME_MAX 64
#define FOS_BLUEZ_ADDRESS_LEN 18 /* "aa:bb:cc:dd:ee:ff" and its NUL */
#define FOS_BLUEZ_NOTE_MAX 128

/* What a device says it is (fos_bluez_kinds). */
enum {
    FOS_BLUEZ_KEYBOARD = 1,
    FOS_BLUEZ_MOUSE = 2,
    FOS_BLUEZ_INPUT = 4, /* a human interface device of any kind */
};

/* One org.bluez.Device1 of the adapter, as its properties say. */
typedef struct {
    char address[FOS_BLUEZ_ADDRESS_LEN];
    char name[FOS_BLUEZ_NAME_MAX]; /* Name, else "" */
    char icon[24];                 /* Icon, else "" */
    uint32_t device_class;         /* Class of Device (BR/EDR), 0 when not said */
    uint16_t appearance;           /* GAP Appearance (LE), 0 when not said */
    uint8_t hid_service;           /* its UUIDs list HID (0x1124) or HID over GATT (0x1812) */
    uint8_t paired;
    uint8_t trusted;
    uint8_t connected;
    uint8_t heard; /* an RSSI: heard in the discovery under way */
    int16_t rssi;
} fos_bluez_device_t;

typedef struct {
    uint8_t adapter;     /* an adapter is there (the first, hci0) */
    uint8_t powered;     /* Powered */
    uint8_t discovering; /* Discovering */
    uint8_t blocked;     /* PowerState off-blocked: rfkill */
    int count;           /* devices[] filled */
    fos_bluez_device_t devices[FOS_BLUEZ_DEVICES_MAX];
} fos_bluez_state_t;

/* What the device's properties say it is: FOS_BLUEZ_KEYBOARD and
 * FOS_BLUEZ_MOUSE from its Class of Device, Appearance or Icon, and
 * FOS_BLUEZ_INPUT for any human interface device (those two, a gamepad, a
 * tablet, or a device that lists the HID service). 0: no input device. */
int fos_bluez_kinds(const fos_bluez_device_t *device);

/* "aa:bb:cc:dd:ee:ff": six hex pairs and five colons, either case. */
bool fos_bluez_address_ok(const char *address);

/* 0 when the system bus answers (libsystemd loaded, the bus open); a negative
 * errno when not. Every call below opens it first if it is not. */
int fos_bluez_open(void);
void fos_bluez_close(void);

/* The adapter and its devices (GetManagedObjects). 0, or a negative errno;
 * 0 with `adapter` 0 when BlueZ has none (or does not run). */
int fos_bluez_read(fos_bluez_state_t *out);

/* The adapter's Powered. On a radio rfkill blocks, on unblocks it first
 * (/dev/rfkill: root's). 0, or a negative errno with the reason in
 * fos_bluez_error. */
int fos_bluez_set_powered(bool on);

/* Where the rfkill switches are: /dev/rfkill, a file of a test's. */
extern const char *fos_bluez_rfkill_path;

/* Start (on) or stop BlueZ's discovery for this connection, of both radios. */
int fos_bluez_discover(bool on);

/* Pair with one of the devices heard ("aa:bb:cc:dd:ee:ff"), then trust it and
 * connect it: started here, run by fos_bluez_pump. -EBUSY while another
 * pairing runs, -EINVAL for an address that is none. */
int fos_bluez_pair(const char *address);

/* Forget one device: its bond and its link (Adapter1.RemoveDevice). */
int fos_bluez_forget(const char *address);

/* Wait for the bus at most `wait_us` and run what came: the pairing's
 * replies. 1 when a pairing ended (fos_bluez_pair_result), 0 else, negative
 * when the bus is gone. */
int fos_bluez_pump(uint64_t wait_us);

/* The address being paired, "" when none. */
const char *fos_bluez_pairing(void);

/* How the last pairing ended, once: 1 paired (and connected, or BlueZ
 * connects it when it comes), -1 failed with the reason at `note`, 0 nothing
 * new since the last ask. */
int fos_bluez_pair_result(char *note, size_t cap);

/* The last failure's text ("" none): a D-Bus error's message, or what could
 * not be loaded. */
const char *fos_bluez_error(void);
