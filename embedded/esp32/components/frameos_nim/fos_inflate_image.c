#include "fos_inflate_image.h"

#include "esp_heap_caps.h"
#include "miniz.h"

bool fos_inflate_image(const uint8_t *in, size_t in_len, uint8_t *out, size_t out_len)
{
    tinfl_decompressor *state = heap_caps_malloc(sizeof(tinfl_decompressor), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (state == NULL)
        return false;
    tinfl_init(state);
    size_t in_size = in_len, out_size = out_len;
    tinfl_status status = tinfl_decompress(state, in, &in_size, out, out, &out_size,
                                           TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF);
    heap_caps_free(state);
    return status == TINFL_STATUS_DONE && out_size == out_len;
}

uint8_t *fos_inflated_image(const uint8_t *in, size_t in_len, size_t out_len)
{
    uint8_t *out = heap_caps_malloc(out_len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (out != NULL && !fos_inflate_image(in, in_len, out, out_len)) {
        heap_caps_free(out);
        out = NULL;
    }
    return out;
}
