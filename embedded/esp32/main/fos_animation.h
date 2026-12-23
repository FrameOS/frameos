/*
 * Animation mode: a scene that asks for a new frame faster than once a
 * second (its `refreshInterval` below 1 s), on a display that shows a frame
 * the moment it is drawn — an LCD. E-paper keeps the whole-second loop: a
 * refresh there takes seconds whatever the scene asks.
 *
 * While animating, the render task paces frames by the interval in
 * microseconds instead of sleeping in whole seconds, and does per second what
 * it otherwise does per pass: the settings and command pulls, the battery and
 * charger reads, the Nim settings it pushes, the metrics sample. A frame is
 * logged in full (render:scene … render:done, the cloud's render announce,
 * the backend's image push) once in FOS_ANIMATION_LOG_US, with a
 * `render:animation` summary of the frames in between; the others are quiet,
 * like the Linux runner's fast-render log pause. The first frame of an
 * animation is always logged: it is the render:done a deploy waits for.
 *
 * A burst gets the same rules: outside animation, frames the scene itself
 * asked for (its render rule after a touch or a key) that start within
 * FOS_ANIMATION_BURST_US of the last one's end. A finger dragged over the
 * Touch test asked for one every 30 ms, and each logged ~2 KB in full (the
 * console's 2 KB buffer full, at 115200 baud) and ran the per-pass pulls:
 * ~300 ms a frame on the SenseCAP Indicator for a ~90 ms render
 * (2026-10-26). In a burst the pulls run once a second and one frame in
 * FOS_ANIMATION_LOG_US logs in full, the first among them; when the burst
 * ends the caller logs its summary and, if its last frame was quiet, makes
 * up the render announce and the backend push that frame skipped.
 *
 * A fast loop is a burst too: a scene that asks for frames faster than once
 * a second on a panel that does not animate (e-paper), which the whole-second
 * loop renders on every pass. Each of those passes logged in full: the
 * Kitchen sink on the reTerminal Sticky sent seven lines a second to its
 * backend, which dropped them (`log:dropped`) and flipped the frame's status
 * twice a second (2026-11-24). Its timed frames are a burst's, with up to
 * FOS_ANIMATION_LOOP_GAP_US between one's end and the next one's start: a
 * pass's pulls or a refresh waited for can hold a frame past the burst's
 * second, which would end the burst and log in full every few seconds. Like
 * the Linux runner's fast-render log pause (runner.nim), which counts a scene
 * under a one-second interval.
 *
 * The input hold: on a panel that answers a tap at once, the render task
 * must not be on the network or writing to flash while someone is tapping. It
 * also drains the touch queue, so a tap made during either waits it out, and
 * the ones behind it arrive in one go. The hold starts at the first touch or key and
 * lasts until FOS_INPUT_HOLD_QUIET_US without one, FOS_INPUT_HOLD_MAX_US at
 * the most (the log queue is bounded, and a plane should hear from its frame).
 * The caller runs what it held back once, when it is released.
 *
 * Pure: no IDF, no clock of its own (the caller passes esp_timer time), so
 * main/tests/test_fos_animation.c runs it on the host.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

/* The pulls, sensors and settings pushes: once a second while animating. */
#define FOS_ANIMATION_HOUSEKEEPING_US (1000LL * 1000LL)
/* One frame logged in full, with the summary of the frames before it. */
#define FOS_ANIMATION_LOG_US (10LL * 1000LL * 1000LL)
/* Frames the scene asked for this close together are one burst. */
#define FOS_ANIMATION_BURST_US (1000LL * 1000LL)
/* A fast loop's frames this close together (fos_animation_set_loop). */
#define FOS_ANIMATION_LOOP_GAP_US (3LL * 1000LL * 1000LL)

typedef struct {
    bool active;
    bool loop;               /* a fast loop: its timed frames are a burst's */
    int64_t period_us;       /* the scene's interval */
    int64_t next_due_us;     /* when the next frame should start */
    int64_t housekeeping_us; /* the last pass that did the per-second work */
    int64_t logged_us;       /* the last frame logged in full; 0 = none yet */
    /* The frames since logged_us (the summary's window), or of the burst. */
    uint32_t frames;
    int64_t render_us_sum;
    int64_t render_us_max;
    /* Of the window's frames, the waits the scene asked for after each: its
     * next sleep (fos_animation_asked) or else its interval. The summary's
     * `periodMs` is their average: a scene at 0.05 s that asks for its next
     * frame in a second (a page that only ticks a clock) is not 1 fps against
     * a 20 fps target (the Kitchen sink, the hardware bench, 2026-11-27). */
    int64_t wait_us_sum;
    bool wait_open;          /* the last frame counted can still be asked for */
    /* Of the window, the time scenes took to start (fos_animation_scene_started):
     * not animation, so not in its frame rate. */
    int64_t started_us;
    /* A burst, outside animation. */
    int64_t burst_start_us;  /* its first frame started */
    int64_t burst_last_us;   /* its last frame ended; 0 = no burst */
    int64_t burst_logged_us; /* its last frame logged in full; 0 = none */
    bool burst_owed;         /* its last frame was quiet */
} fos_animation_t;

typedef struct {
    uint32_t frames;
    int64_t window_us;
    uint32_t fps_x10;     /* frames per second, times ten */
    uint32_t avg_ms;      /* render time per frame */
    uint32_t max_ms;
    uint32_t period_ms;   /* the wait the scene asked for between frames, on average */
} fos_animation_stats_t;

/* Whether a scene interval is an animation here: positive and below a
 * second, on a display that shows frames at once, on a frame that is not
 * going to deep-sleep between them. */
bool fos_animation_wanted(double scene_interval_s, bool lcd, bool deep_sleep);

/* The scene's interval as the runtime reports it (frameos_nim_scene_interval),
 * made fit for the rules here. A wait a scene's rhythm works out from a due
 * time (a layout's, scene_rhythm.nim: due minus now, in seconds since boot)
 * can land a hair under a whole second: in the second before uptime reaches
 * a power of two (32, 256, 512 s...), now + 1 rounds onto the coarser grid
 * above it and the difference is 0.99999999999994. Within 10 ms of a whole
 * number of seconds it is that number. 0, a negative or a NaN: the scene has
 * no opinion (0). */
double fos_scene_interval_snap(double seconds);

/* What a pass waits when the scene has no opinion (no scene, no interval,
 * a server-rendered pull that did not say). A frame has no interval of its
 * own: its scenes do. */
#define FOS_PASS_DEFAULT_SECONDS 300

/* The pass loop's interval in whole seconds: the scene's, else
 * FOS_PASS_DEFAULT_SECONDS. Under a second is one second: the scene's
 * still, never the default. A 1 s clock in a layout whose wait came out
 * 0.9999 s stood still for five minutes now and then on a reTerminal Sticky
 * (2026-11-10). At most a week. */
uint32_t fos_pass_interval_seconds(double scene_interval_s);

/* Once per pass, before the render: start, retime or stop. True when the
 * mode changed (the caller logs the start or the stop). Stopping leaves the
 * window's stats for fos_animation_take_stats. */
bool fos_animation_update(fos_animation_t *a, bool wanted, double scene_interval_s, int64_t now_us);

/* Whether this pass does the per-second work: once a second while
 * animating or in a burst, every pass otherwise. Marks it done when it
 * answers true. */
bool fos_animation_housekeeping_due(fos_animation_t *a, int64_t now_us);

/* Whether the frame starting now is quiet (not logged in full). False for
 * the first frame of an animation and once every FOS_ANIMATION_LOG_US, and
 * always outside animation. */
bool fos_animation_frame_quiet(const fos_animation_t *a, int64_t now_us);

/* The summary of the frames since the last full log, and a new window from
 * `now_us`: call before a frame that is not quiet, and when animation stops.
 * False when there is nothing to report (no frames in the window). */
bool fos_animation_take_stats(fos_animation_t *a, int64_t now_us, bool logged_frame,
                              fos_animation_stats_t *out);

/* A frame that started at `start_us` was shown at `end_us`: counts it, and
 * the next one is due a period after this one started — at once when this
 * one took longer than that (no catch-up burst after a slow frame). */
void fos_animation_frame_done(fos_animation_t *a, int64_t start_us, int64_t end_us);

/* The scene asked for its next frame `asked_us` after the one that started at
 * `start_us` (logic/nextSleepDuration): due then, and the window's period is
 * what it asked for, not its interval. */
void fos_animation_asked(fos_animation_t *a, int64_t start_us, int64_t asked_us);

/* What the render that started at `start_us` left for the next frame: its
 * nextSleep (logic/nextSleepDuration) when it set one (0 or more), else the
 * scene's interval as the render left it (more than 0), which is how a scene
 * in a layout says when it is next due (scene_rhythm.nim: the layout's wait
 * is until the scene it wraps is due again). Neither: the period
 * fos_animation_frame_done went by. Without the interval, a frame came a
 * period after the one before, the period of the render before it: a pass
 * too early, the scene not due in it, then one too late (a watch face in a
 * layout ran two passes a second and ticked up to 0.45 s late, 2026-12-21). */
void fos_animation_render_left(fos_animation_t *a, int64_t start_us, double next_sleep_s, double interval_s);

/* The frame that started at `start_us` was a scene's first, its start: the
 * runtime compiled its code and drew it for the first time (the Pixel toys
 * on the SenseCAP Indicator, 0.6 s; a copy that built its palettes as it
 * loaded, 2.3 s; a Color cycling scene's first picture, 1.7 s). That is the
 * switch's time, on its own render line, not a frame of the animation: it
 * counts in neither the window's frames nor its seconds. Counted in, a switch
 * from one animating scene to another read as one 2.6 s frame among 75 ms ones
 * and a third off the frame rate (the hardware bench, 2026-11-16). The next
 * frame is due at once. */
void fos_animation_scene_started(fos_animation_t *a, int64_t start_us, int64_t end_us);

/* Microseconds until the next frame is due (0: now). 0 outside animation. */
int64_t fos_animation_wait_us(const fos_animation_t *a, int64_t now_us);

/* Whether a frame the scene asked for, starting now outside animation, is
 * quiet: it is in a burst, and one of the burst's frames logged in full less
 * than FOS_ANIMATION_LOG_US ago. */
bool fos_animation_burst_quiet(const fos_animation_t *a, int64_t now_us);

/* Outside animation: a frame the scene asked for started at `start_us`,
 * ended at `end_us`, logged in full or quiet. */
void fos_animation_burst_frame_done(fos_animation_t *a, int64_t start_us, int64_t end_us, bool quiet);

/* Whether the scene's interval makes a fast loop here: positive and below a
 * second, while not animating (an LCD's animation logs its own way). */
bool fos_animation_fast_loop(double scene_interval_s, bool animating);

/* Once per pass, with fos_animation_fast_loop's answer: while it holds, the
 * caller counts the pass's timed render as a burst frame, and the gap that
 * keeps a burst going is FOS_ANIMATION_LOOP_GAP_US. When it stops, the burst
 * ends on the burst's own second. */
void fos_animation_set_loop(fos_animation_t *a, bool loop);

/* Animating or in a burst (a fast loop's included): the passes come once a
 * second or faster, and a line every pass would say once a second what it
 * said the second before. */
bool fos_animation_steady(const fos_animation_t *a, int64_t now_us);

#define FOS_INPUT_HOLD_QUIET_US (10 * 1000000LL)
#define FOS_INPUT_HOLD_MAX_US (60 * 1000000LL)

typedef struct {
    int64_t since_us; /* 0: not holding */
    int64_t last_input_us;
} fos_input_hold_t;

/* A touch or a key: starts the hold, or extends it. */
void fos_input_hold_note(fos_input_hold_t *h, int64_t now_us);

/* Whether the network is being held back right now. */
static inline bool fos_input_hold_engaged(const fos_input_hold_t *h) { return h->since_us != 0; }

/* True, once, when the hold is over: the caller owes what it held back. */
bool fos_input_hold_release(fos_input_hold_t *h, int64_t now_us);

/* Pictures that follow each other quickly are drawn on a partial-refresh
 * e-paper the way a tapping session's are (fos_display_update's
 * `input_recent`): on the reTerminal E1003 one DU waveform over all that
 * changed, greys as a halftone settled with GC16 once they pause, and a full
 * refresh after FOS_PARTIAL_MAX_WHILE_INPUT of them, not 20; after it they go
 * on the same way. Outside a tap's hold the balls of the Kitchen sink's Motion
 * page flashed a GC16 over each changed rectangle with a grey (an
 * anti-aliased edge) every frame (2026-11-10). Quick: a scene whose own
 * interval is under FOS_PICTURES_FAST_US (it says so from its first frame, as
 * the GC16s in front of a frame can space the frames out further), or a
 * picture within that long of the one before (an editor's slider, a remote).
 * It is the time the halftone waits to settle (frameos_display.c). */
#define FOS_PICTURES_FAST_US (2500 * 1000LL)

bool fos_pictures_fast(double scene_interval_s, int64_t last_picture_us, int64_t now_us);

/* The grey partial (docs/epaper-waveforms.md "While it moves, black and
 * white"): whether the picture going up is one of a movement, drawn black and
 * white with its greys owed, or one that stays, whose greys go up with it. It
 * moves with a finger on the glass (held still included) or input queued
 * behind it, when the scene draws again within a second (an animation, a
 * glide, a clock's seconds), and when somebody types or taps along: asked for
 * by another input than the picture before it, less than FOS_GREY_STILL_US
 * after that one. A tap's own two pictures (the button let go, the scene it
 * opened) are one input's and no burst. Pictures under a finger are not
 * counted. `asked_us`: when somebody last asked for something. */
#define FOS_GREY_STILL_US (600 * 1000LL)
typedef struct {
    int64_t picture_us; /* the last picture with no finger down; 0: none */
    int64_t asked_us;   /* what it answered */
} fos_grey_pace_t;
bool fos_grey_moving(fos_grey_pace_t *p, bool finger_down, bool input_queued, double scene_interval_s,
                     int64_t asked_us, int64_t now_us);
/* Whether greys owed go up now: nothing of the above, nobody touched it for
 * FOS_GREY_STILL_US, and no picture due within a second. */
bool fos_grey_settles(bool finger_down, bool input_queued, int64_t last_input_us, int64_t next_picture_us,
                      int64_t now_us);

/* Who the input hold is for: a partial-refresh e-paper panel, and any board
 * with a touch screen or keys. On the SenseCAP Indicator's LCD a settings pull
 * of 1.4 to 2.6 s ran on the render task between taps and held each one 2.5 to
 * 3.5 s; on the E1003 a 2.8 s one held the scene switcher's close
 * (2026-11-10). An event from HTTP, the cloud or the console notes the hold
 * like a tap does, on the same boards. */
bool fos_input_hold_applies(bool partial_panel, bool touch, bool keys);

/* Whether the picture push to the backend stops and gives the render task
 * back: a big panel's picture is 1.3 MB, 8 to 14 s on Wi-Fi (the E1003,
 * 2026-11-10), and a tap or a key, a deferred event, or a render asked for
 * must not wait it out. On the backend link task nobody is waiting. */
bool fos_image_push_yields(bool on_link_task, bool input_queued, bool events_deferred, bool render_asked);

/* Whether a frame's picture goes to the backend. While an animation runs,
 * once per scene: on an LCD a push hashes, copies and uploads the 460 KB
 * picture, and the frames around it took up to 115 ms instead of 75 (the
 * SenseCAP's DVD logo, 17.4 fps with a push every 10 s, 18.0 without,
 * 2026-11-10). `scene_pushed`: this scene's picture is on the backend
 * already. A preview of an animation is a picture of it, not a stream. */
bool fos_animation_push_wanted(bool animating, bool scene_pushed);

/* Whether the backend's round trips (logs, picture push, the scenes, settings
 * and commands pulls) run on the backend link task this pass rather than on
 * the render task: a 1 s clock stood still for up to 10 s while they ran
 * there (2026-11-10). Not on a frame about to deep-sleep (the pulls must be
 * done before it goes) and not on a boot's first pass (its render waits for
 * what the sleep held). */
bool fos_backend_link_on(bool link_task, bool deep_sleep_now, uint32_t render_attempts);

/* Whether a nudge to pull the commands (the backend's, a new address, a
 * store action) is handed to the backend link task rather than pulled on the
 * render task: while the link has the round trips, a pull there held renders
 * and taps for its connect timeout when the backend hung. `pull_here`: the
 * one asking needs the answer in the very next render (the voice relay, which
 * releases the panel right after) and the render task pulls it itself. */
bool fos_commands_nudge_to_link(bool link_on, bool pull_here);

/* A commands answer that says `sync`: a deploy is waiting that the frame does
 * not hold. Its set must be in before its commands run (a switch queued
 * behind a push names a scene from it: run first, it failed and the old scene
 * rendered, E1002 2026-10-24), and one more pull then reports the new ETags,
 * so the backend records the deploy. `reporting`: this answer is that pull's,
 * whose own `sync` is not made (never a third pull).
 *
 * The task that pulled the answer downloads the set with it: a 35-scene,
 * 1.48 MB deploy downloaded on the render task froze a reTerminal Sticky's
 * screen and dropped its taps for 42 s (2026-11-23). True on the link task
 * when the answer's set and settings are fetched there, before the answer is
 * handed to the render task. */
bool fos_sync_fetch_with_pull(bool sync, bool reporting);

/* What the render task does with such an answer. `fetched_with_pull`: the
 * link task fetched its set and settings (fos_sync_fetch_with_pull); without
 * that (a frame about to deep-sleep, the voice relay's pull here) the render
 * task downloads them itself, as nobody else will before its commands run.
 * `link_on`: the link task has the round trips now, and the pull that reports
 * is its (a backend that hung held the render task for the connect timeout);
 * otherwise this task makes it, before a sleep the link would not see. */
typedef struct {
    bool fetch_here;     /* download the set and settings on this task, before the commands */
    bool take_fetched;   /* take what the link task fetched with the pull, before the commands */
    bool report_here;    /* one more pull on this task after the commands */
    bool report_on_link; /* that pull is the link task's */
} fos_sync_plan_t;
fos_sync_plan_t fos_sync_plan(bool sync, bool reporting, bool fetched_with_pull, bool link_on);

/* Whether the idle wait goes on at `now_us`: until `wait_until_us`, and past
 * it while the display's own task still refreshes the glass (a timed render
 * waits for it; one somebody asks for leaves the wait by its bit). */
bool fos_idle_wait_goes_on(int64_t now_us, int64_t wait_until_us, bool panel_refreshing);

/* A timed render (its interval ran out, nobody asked) does not start under a
 * finger: the tap's own render would wait for all of it (a clock's 385 ms, a
 * slideshow's 0.5-0.7 s on a SenseCAP Indicator). It waits for the lift, at
 * most FOS_TIMED_UNDER_FINGER_MAX_US past its time (a finger held on the
 * glass for long is not a tap). docs/realtime-rendering.md "A press shows at
 * once". */
#define FOS_TIMED_UNDER_FINGER_MAX_US 1500000
bool fos_timed_render_waits_for_finger(int64_t now_us, int64_t due_us, bool finger_down);

/* A render a finger asked for (a stroke being drawn) on a glass that runs one
 * waveform at a time (the IT8951) while it still runs the last picture's: how
 * long to hold its start (us) so the picture is ready as the glass frees,
 * and carries what the finger did meanwhile. `free_at_us` when the glass
 * frees (0: now), `lead_us` how long such a render takes to the panel's
 * update (fos_glass_lead_note; 0: not known yet). 0: start now. Never longer
 * than FOS_GLASS_SLOT_MAX_US (a waveform's estimate gone wrong costs no more).
 * docs/realtime-rendering.md "A stroke on e-paper". */
#define FOS_GLASS_SLOT_MARGIN_US 30000
#define FOS_GLASS_SLOT_MIN_US 10000
#define FOS_GLASS_SLOT_MAX_US 600000
#define FOS_GLASS_LEAD_DEFAULT_US 250000
int64_t fos_glass_slot_wait_us(int64_t now_us, int64_t free_at_us, int64_t lead_us);
/* Such a render took `sample_us` from its pass's start to the update: the
 * lead smoothed (`previous` 0: none yet), each sample held to 10 ms..1 s. */
int64_t fos_glass_lead_note(int64_t previous_us, int64_t sample_us);

/* Keys on a slow panel (docs/realtime-rendering.md "Keys on a slow panel"):
 * on an e-paper that refreshes whole and slowly (the 13.3" Spectra's half
 * minute and more) a render a key asked for waits until the keys have been
 * quiet a while, so right, right is one refresh showing where the second right
 * went, not two (the reTerminal E1004, 2026-12-02). How long the keys must be
 * quiet, from how long the panel's last full refresh took (`refresh_ms`, 0:
 * none yet): a tenth of it, none under FOS_KEY_GATHER_MIN_REFRESH_MS (an LCD,
 * a partial update) and at most FOS_KEY_GATHER_QUIET_MAX_US: a second, because
 * the wait comes before the refresh and adds to the time to the first flash.
 * Presses further apart than that are a refresh each (the owner's call). */
#define FOS_KEY_GATHER_MIN_REFRESH_MS 2000
#define FOS_KEY_GATHER_QUIET_MAX_US (1000 * 1000LL)
#define FOS_KEY_GATHER_MAX_US (12 * 1000000LL)
int64_t fos_key_gather_quiet_us(uint32_t refresh_ms);

/* Whether such a render still waits at `now_us`: a key is down (its press,
 * delivered at its `up`, or its hold is still to come), or the newest key
 * edge (`last_key_us`, 0: none) is younger than `quiet_us`. Never more than
 * FOS_KEY_GATHER_MAX_US past `started_us`: a key pressed again and again
 * draws all the same. */
bool fos_key_gather_goes_on(int64_t now_us, int64_t started_us, int64_t last_key_us, int64_t quiet_us,
                            bool key_down);

/* Whether a load starting now gets the buzzer's quiet taps
 * (fos_buzzer_loading_begin): e-paper has no loading mark to draw, and a
 * frame must not tap at a room nobody is in, so only when someone at the frame
 * touched it or pressed a key moments ago. `last_input_us` 0: nobody has. */
bool fos_loading_taps_wanted(bool lcd, bool sounds_on, bool render_held, int64_t last_input_us, int64_t now_us);

/* True once a burst is over (no frame for FOS_ANIMATION_BURST_US) that is
 * worth saying so: more than one frame, or a quiet last frame. `out` gets
 * its frames and their times, `owed` whether its last frame was quiet. */
bool fos_animation_burst_end(fos_animation_t *a, int64_t now_us, fos_animation_stats_t *out, bool *owed);
