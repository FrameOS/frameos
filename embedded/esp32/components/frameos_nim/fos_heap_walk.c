#include "fos_heap_walk.h"

#include "esp_heap_caps.h"
#include "esp_ipc.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "heap_private.h"
#include "sdkconfig.h"

typedef struct {
    uint32_t caps;
    size_t largest;
} heap_walk_t;

static void walk_here(void *arg)
{
    heap_walk_t *walk = (heap_walk_t *)arg;
    walk->largest = heap_caps_get_largest_free_block(walk->caps);
}

/* The largest block this heap gives now, to 4 KB, if it is over `best`. */
static size_t largest_given(multi_heap_handle_t heap, size_t best)
{
    size_t over = multi_heap_free_size(heap);
    /* What is asked for here is no low of the heap's (heapinfo's
     * min_ever_free, which the bench goes by). */
    size_t lowest = multi_heap_reset_minimum_free_bytes(heap);
    while (over > best + 4096) {
        size_t size = best + (over - best) / 2;
        void *block = multi_heap_malloc(heap, size);
        if (block != NULL) {
            multi_heap_free(heap, block);
            best = size;
        } else {
            over = size;
        }
    }
    multi_heap_reset_minimum_free_bytes(heap);
    multi_heap_restore_minimum_free_bytes(heap, lowest);
    return best;
}

size_t fos_heap_largest_free_block(uint32_t caps)
{
    if (caps & MALLOC_CAP_SPIRAM) {
        size_t largest = 0;
        heap_t *heap;
        SLIST_FOREACH(heap, &registered_heaps, next) {
            if (heap->heap != NULL && heap_caps_match(heap, caps)) largest = largest_given(heap->heap, largest);
        }
        return largest;
    }
    heap_walk_t walk = {.caps = caps, .largest = 0};
#if CONFIG_FREERTOS_NUMBER_OF_CORES > 1 && CONFIG_ESP_IPC_ENABLE
    if (!(xPortGetCoreID() != 0 && !xPortInIsrContext() &&
          xTaskGetSchedulerState() == taskSCHEDULER_RUNNING &&
          esp_ipc_call_blocking(0, walk_here, &walk) == ESP_OK))
#endif
        walk_here(&walk);
    return walk.largest;
}
