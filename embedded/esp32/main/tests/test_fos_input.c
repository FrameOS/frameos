/* Host test of fos_input.c: the JSON an input struct (fos_input_t) is
 * written as where it leaves the render task — the relay to a plane that
 * renders for the frame, the queue from another task. Every string below is
 * what the producers (fos_touch.c, fos_buttons.c, fos_bt.c) wrote themselves
 * before they handed over values, byte for byte: a plane reads them as it did.
 *
 *   cc -std=c11 -Wall -Wextra -Werror -O2 -Imain -Icomponents/frameos_nim/include \
 *      main/fos_input.c main/fos_events_gen.c main/fos_json_guard.c main/tests/test_fos_input.c -o t && ./t
 *
 * Run by backend/app/tasks/tests/test_esp32_events_contract.py.
 */
#include <stdio.h>
#include <string.h>

#include "fos_input.h"

static int checks = 0, failures = 0;

static void expect(const fos_input_t *input, const char *name, const char *json, int line)
{
    checks++;
    char buf[FOS_INPUT_JSON_MAX];
    int len = fos_input_json(input, buf, sizeof(buf));
    const char *got_name = fos_input_name(input);
    if (len != (int)strlen(json) || strcmp(buf, json) != 0 || got_name == NULL || strcmp(got_name, name) != 0) {
        failures++;
        printf("FAIL line %d: %s %s\n  want %s %s\n", line, got_name ? got_name : "(null)", buf, name, json);
    }
}
#define EXPECT(input, name, json) expect(&(input), name, json, __LINE__)

/* fos_json_guard.c's fos_log_event ends here; nothing this test runs logs. */
void frameos_nim_log_hook(const char *msg) { (void)msg; }

int main(void)
{
    /* fos_touch.c: a move with where the finger passed, a down, an up. */
    fos_input_t move = {.event = FOS_EVENT_ID_POINTER_MOVE, .flags = FOS_INPUT_POSITION | FOS_INPUT_STAMPED,
                        .pointer_type = 1, .action = -1, .pointer_id = 1, .buttons = 1, .x = 16000, .y = 32767,
                        .at_ms = 123456789012LL, .trail_len = 2, .trail = {10, 20, 30, 40}};
    EXPECT(move, "pointerMove",
           "{\"x\":16000,\"y\":32767,\"pointerId\":1,\"pointerType\":\"touch\",\"buttons\":1,"
           "\"atMs\":123456789012,\"points\":[10,20,30,40]}");
    move.trail_len = 0;
    EXPECT(move, "pointerMove",
           "{\"x\":16000,\"y\":32767,\"pointerId\":1,\"pointerType\":\"touch\",\"buttons\":1,\"atMs\":123456789012}");
    fos_input_t down = {.event = FOS_EVENT_ID_POINTER_DOWN, .flags = FOS_INPUT_POSITION | FOS_INPUT_STAMPED,
                        .pointer_type = 1, .action = -1, .pointer_id = 2, .buttons = 1, .x = 0, .y = 5, .at_ms = 9};
    EXPECT(down, "pointerDown",
           "{\"x\":0,\"y\":5,\"pointerId\":2,\"pointerType\":\"touch\",\"button\":0,\"buttons\":1,\"atMs\":9}");
    fos_input_t up = down;
    up.event = FOS_EVENT_ID_POINTER_UP;
    up.buttons = 0;
    EXPECT(up, "pointerUp",
           "{\"x\":0,\"y\":5,\"pointerId\":2,\"pointerType\":\"touch\",\"button\":0,\"buttons\":0,\"atMs\":9}");
    /* A full trail fits. */
    move.trail_len = FOS_INPUT_TRAIL_MAX;
    for (int i = 0; i < 2 * FOS_INPUT_TRAIL_MAX; i++) move.trail[i] = 32767;
    char big[FOS_INPUT_JSON_MAX];
    checks++;
    if (fos_input_json(&move, big, sizeof(big)) <= 0) {
        failures++;
        printf("FAIL: a full trail does not fit FOS_INPUT_JSON_MAX\n");
    }

    /* fos_bt.c: the mouse (relative, pointer 0) and the keyboard. */
    fos_input_t rel = {.event = FOS_EVENT_ID_POINTER_MOVE, .flags = FOS_INPUT_RELATIVE, .pointer_type = 0,
                       .action = -1, .pointer_id = 0, .buttons = 1, .x = 3, .y = -4};
    EXPECT(rel, "pointerMove",
           "{\"pointerId\":0,\"pointerType\":\"mouse\",\"movementX\":3,\"movementY\":-4,\"buttons\":1}");
    fos_input_t click = {.event = FOS_EVENT_ID_POINTER_DOWN, .flags = FOS_INPUT_STAMPED, .pointer_type = 0,
                         .action = -1, .button = 1, .buttons = 2, .at_ms = 7};
    EXPECT(click, "pointerDown", "{\"pointerId\":0,\"pointerType\":\"mouse\",\"button\":1,\"buttons\":2,\"atMs\":7}");
    fos_input_t wheel = {.event = FOS_EVENT_ID_WHEEL, .action = -1, .x = 0, .y = -1, .buttons = 1};
    EXPECT(wheel, "wheel", "{\"deltaX\":0,\"deltaY\":-1}");
    fos_input_t gone = {.event = FOS_EVENT_ID_POINTER_CANCEL, .action = -1, .buttons = 3};
    EXPECT(gone, "pointerCancel", "{\"pointerId\":0,\"pointerType\":\"mouse\"}");
    fos_input_t key = {.event = FOS_EVENT_ID_KEY_DOWN, .flags = FOS_INPUT_REPEAT, .action = -1, .code = 30};
    EXPECT(key, "keyDown", "{\"linuxCode\":30,\"repeat\":true}");
    key.event = FOS_EVENT_ID_KEY_UP;
    key.flags = 0;
    EXPECT(key, "keyUp", "{\"linuxCode\":30}");

    /* fos_buttons.c: a gpio edge, a crown's press. */
    fos_input_t edge = {.event = FOS_EVENT_ID_GPIO,
                        .flags = FOS_INPUT_LEVEL | FOS_INPUT_STAMPED | FOS_INPUT_WAKE | FOS_INPUT_CLAIMED,
                        .action = 0, .code = 5, .at_ms = 1000, .label = "UP", .role = "up"};
    EXPECT(edge, "gpio",
           "{\"pin\":5,\"label\":\"UP\",\"role\":\"up\",\"level\":0,\"action\":\"down\",\"wake\":true,"
           "\"claimed\":true,\"atMs\":1000}");
    edge.action = 1;
    edge.flags = FOS_INPUT_LEVEL | FOS_INPUT_STAMPED;
    edge.role[0] = '\0';
    snprintf(edge.label, sizeof(edge.label), "A \"key\"\\");
    EXPECT(edge, "gpio",
           "{\"pin\":5,\"label\":\"A \\\"key\\\"\\\\\",\"level\":1,\"action\":\"up\",\"atMs\":1000}");
    fos_input_t press = {.event = FOS_EVENT_ID_BUTTON, .action = 0, .code = 3, .label = "NEXT", .role = "next"};
    EXPECT(press, "button", "{\"pin\":3,\"label\":\"NEXT\",\"role\":\"next\",\"action\":\"press\"}");
    /* A label that fills its 32 bytes, no terminator: read no further. */
    memset(press.label, 'K', sizeof(press.label));
    press.role[0] = '\0';
    EXPECT(press, "button",
           "{\"pin\":3,\"label\":\"KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKK\",\"action\":\"press\"}");

    /* No room, no half a payload; no such event, no name. */
    char small[16];
    checks++;
    if (fos_input_json(&down, small, sizeof(small)) != -1 || small[0] != '\0') {
        failures++;
        printf("FAIL: a payload that does not fit\n");
    }
    fos_input_t none = {.event = 255};
    checks++;
    if (fos_input_name(&none) != NULL) {
        failures++;
        printf("FAIL: an id past the contract's has a name\n");
    }
    checks++;
    if (sizeof(fos_input_t) != FOS_INPUT_SIZE) {
        failures++;
        printf("FAIL: fos_input_t is %zu bytes\n", sizeof(fos_input_t));
    }

    printf("%d checks, %d failures\n", checks, failures);
    return failures == 0 ? 0 : 1;
}
