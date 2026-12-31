# Built the way the runtime is (the Makefile's -d:useMalloc). The cases stop
# the link's thread and start another, which the runtime never does, and
# with Nim's own allocator the second link thread crashed in `listRemove`
# freeing the log channel's buffer, which the first one had grown.
switch("define", "useMalloc")
