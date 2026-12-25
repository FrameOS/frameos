/* A string's or a seq's payload let go: the two tests Nim writes out at each
 * place one goes out of scope, made here once (tools/call_nim_frees.py puts
 * the calls in; fos_nimbase.h declares them). The payload starts with its
 * capacity, whose second highest bit says it is a literal in flash that
 * nothing allocated. */
#include <stdint.h>

typedef intptr_t NI;
#define NIM_STRLIT_FLAG ((uintptr_t)1 << (sizeof(NI) * 8 - 2))

/* Nim's, from system: N_NOCONV and N_NIMCALL are plain C calls here. */
void dealloc(void *p);
void alignedDealloc(void *p, NI align);

void fosNimFree(void *payload)
{
    if (payload && !(*(uintptr_t *)payload & NIM_STRLIT_FLAG)) dealloc(payload);
}

void fosNimFreeAligned(void *payload, NI align)
{
    if (payload && !(*(uintptr_t *)payload & NIM_STRLIT_FLAG)) alignedDealloc(payload, align);
}
