# Built as the ESP32's image is: a Defect jumps to a guard (../defect_guard.nim).
switch("panics", "on")
switch("define", "frameosDefectGuard")
patchFile("stdlib", "excpt", "../../embedded/patched_excpt")
