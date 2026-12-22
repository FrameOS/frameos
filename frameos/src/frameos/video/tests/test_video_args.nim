## What a video's ffmpeg and ffprobe are told (video/args.nim), and what is
## read back: no ffmpeg needed.

import std/[strutils, unittest]
import ../args
from ../player import cleaned, renderWait, cameraWait

proc has(args: seq[string], flag, value: string): bool =
  for i in 0 ..< args.high:
    if args[i] == flag and args[i + 1] == value:
      return true

suite "video args":
  test "a file: only the file protocol, no playlists, looped inside one ffmpeg":
    let args = decodeArgs(VideoSource(input: "/srv/assets/videos/a.mp4"), 800, 480, vfContain, vpRgb565,
      12.5, 29.97, loopFile = true, threads = 3)
    check args.has("-protocol_whitelist", "file")
    check args.has("-threads", "3")
    check args.has("-ss", "12.500")
    check args.has("-stream_loop", "-1")
    check args.has("-pix_fmt", "rgb565le")
    check args[^1] == "pipe:1"
    # The demuxers a file may use: no hls, dash or concat to name other files.
    var formats = ""
    for i in 0 ..< args.high:
      if args[i] == "-format_whitelist": formats = args[i + 1]
    check "mov" in formats.split(',') and "matroska" in formats.split(',')
    check "hls" notin formats.split(',') and "concat" notin formats.split(',')
    # -ss and -stream_loop are the input's: before -i.
    check args.find("-ss") < args.find("-i") and args.find("-stream_loop") < args.find("-i")
    let vf = args[args.find("-vf") + 1]
    check vf.startsWith("fps=2997/100,scale=800:480:force_original_aspect_ratio=decrease")
    check "pad=800:480:(ow-iw)/2:(oh-ih)/2:color=black" in vf

  test "a URL: its scheme's protocols, the pinned host's name, headers without line breaks":
    let source = VideoSource(input: "https://192.0.2.10/v.mp4", scheme: "https", hostHeader: "videos.example",
      headers: @[("x-api-key", "secret"), ("Evil", "a\r\nHost: other"), ("Host", "other"), ("bad:name", "x")])
    let args = decodeArgs(source, 320, 180, vfCover, vpRgba, 0, 30, loopFile = true, threads = 0)
    check args.has("-protocol_whitelist", "https,http,tcp,tls,crypto")
    check args.has("-headers", "Host: videos.example\r\nx-api-key: secret\r\n")
    check "-stream_loop" notin args # a URL is started again by the player
    check "-ss" notin args
    check "-format_whitelist" notin args # playlists (HLS) play where no policy holds the URL
    let held = decodeArgs(VideoSource(input: "https://192.0.2.10/live.m3u8", scheme: "https", denyActive: true),
      320, 180, vfCover, vpRgba, 0, 30, loopFile = false, threads = 0)
    check "-format_whitelist" in held
    let vf = args[args.find("-vf") + 1]
    check "force_original_aspect_ratio=increase" in vf and "crop=320:180" in vf
    let camera = decodeArgs(VideoSource(input: "rtsp://cam/stream", scheme: "rtsp"), 320, 180, vfFill, vpGray,
      0, 15, loopFile = false, threads = 0)
    check camera.has("-protocol_whitelist", "rtsp,rtp,udp,tcp")
    check camera.has("-rtsp_transport", "tcp")
    check camera.has("-pix_fmt", "gray")

  test "a contained picture comes at its own size, the bars not made at all":
    # 16:9 into a square box: its width, bars above and below.
    check frameSize(720, 720, vfContain, 1920, 1080) == (720, 405)
    # A phone's tall picture into a wide box: its height, bars at the sides.
    check frameSize(800, 480, vfContain, 1080, 1920) == (270, 480)
    check frameSize(200, 100, vfContain, 320, 180) == (178, 100)
    check frameSize(320, 180, vfContain, 1280, 720) == (320, 180) # its shape: the box
    # Cover crops to the box and fill stretches to it; a size ffprobe did not
    # say is padded to it, as before.
    check frameSize(720, 720, vfCover, 1920, 1080) == (720, 720)
    check frameSize(720, 720, vfFill, 1920, 1080) == (720, 720)
    check frameSize(720, 720, vfContain, 0, 0) == (720, 720)
    let source = VideoSource(input: "/a.mp4")
    let contained = decodeArgs(source, 720, 720, vfContain, vpRgb565, 0, 30, loopFile = true, threads = 0,
      srcWidth = 1920, srcHeight = 1080)
    check contained[contained.find("-vf") + 1] == "fps=30,scale=720:405:flags=bilinear,setsar=1"
    let unknown = decodeArgs(source, 720, 720, vfContain, vpRgb565, 0, 30, loopFile = true, threads = 0)
    check "pad=720:720:(ow-iw)/2:(oh-ih)/2:color=black" in unknown[unknown.find("-vf") + 1]
    # A decoder that is behind: the nearest pixel to make a picture smaller,
    # the fast bilinear to make one bigger.
    let behind = VideoDecode(fast: true)
    let smaller = decodeArgs(source, 720, 720, vfContain, vpRgb565, 0, 30, loopFile = true, threads = 0,
      decode = behind, srcWidth = 1920, srcHeight = 1080)
    check smaller[smaller.find("-vf") + 1] == "fps=30,scale=720:405:flags=neighbor,setsar=1"
    let bigger = decodeArgs(source, 720, 720, vfContain, vpRgb565, 0, 30, loopFile = true, threads = 0,
      decode = behind, srcWidth = 640, srcHeight = 360)
    check bigger[bigger.find("-vf") + 1] == "fps=30,scale=720:405:flags=fast_bilinear,setsar=1"
    check scaleFlags(false, 1920, 1080, 720, 405) == "bilinear"
    # A still is the box, padded (one frame: nothing to save).
    let still = stillArgs(source, 3, 720, 720, vfContain, vpRgb565)
    check "pad=720:720" in still[still.find("-vf") + 1]

  test "rates, sizes and fits":
    check parseRate("30000/1001") > 29.96 and parseRate("30000/1001") < 29.98
    check parseRate("25/1") == 25
    check parseRate("0/0") == 0 and parseRate("N/A") == 0 and parseRate("") == 0
    check outputFps(59.94, 30) == 30
    check outputFps(24, 30) == 24
    check outputFps(0, 15) == 15
    check outputFps(25, 0) == 25 # 0: the default, 30
    check outputFps(120, 500) == 60 # never past 60
    check frameBytes(800, 480, vpRgba) == 800 * 480 * 4
    check frameBytes(800, 480, vpRgb565) == 800 * 480 * 2
    check parseFit("cover") == vfCover and parseFit("xMidYMid meet") == vfContain and parseFit("none") == vfFill
    check parseFit("nonsense") == vfContain
    check stillArgs(VideoSource(input: "/a.mp4"), 3, 64, 36, vfCover, vpRgba).has("-frames:v", "1")

  test "a still waits as long as its caller says: a second to two minutes, 15 s when it says nothing":
    check stillWaitMs(0) == 0 and stillWaitMs(-3) == 0 and stillWaitMs(NaN) == 0 and stillWaitMs(Inf) == 0
    check stillWaitMs(0.2) == 1000 # never under a second
    check stillWaitMs(15) == 15_000 and stillWaitMs(2.5) == 2500
    check stillWaitMs(900) == MaxStillWaitSeconds * 1000 # the render thread is what waits
    let camera = VideoSource(input: "rtsp://cam/stream", scheme: "rtsp")
    # ffmpeg gives up on a silent camera when the caller would: its timeout is in microseconds.
    check stillArgs(camera, 0, 64, 36, vfCover, vpRgba).has("-timeout", "15000000")
    check stillArgs(camera, 0, 64, 36, vfCover, vpRgba, stillWaitMs(60)).has("-timeout", "60000000")
    check stillArgs(camera, 0, 64, 36, vfCover, vpRgba, stillWaitMs(60)).has("-rtsp_transport", "tcp")
    let page = VideoSource(input: "https://cam/shot.mjpg", scheme: "https")
    check stillArgs(page, 0, 64, 36, vfCover, vpRgba).has("-rw_timeout", "15000000")
    check stillArgs(page, 0, 64, 36, vfCover, vpRgba, stillWaitMs(3)).has("-rw_timeout", "3000000")
    # A frame at the video's own size waits the same, and is a BMP: it says
    # its size, where raw pixels are the box's.
    let whole = wholeStillArgs(camera, 0, stillWaitMs(60))
    check whole.has("-timeout", "60000000") and whole.has("-rtsp_transport", "tcp")
    check whole.has("-frames:v", "1") and whole.has("-c:v", "bmp") and whole.has("-f", "image2")
    check "-vf" notin whole and "rawvideo" notin whole
    check whole[^1] == "pipe:1"
    check wholeStillArgs(VideoSource(input: "/a.mp4"), 2.5).has("-ss", "2.500")
    check "-ss" notin wholeStillArgs(VideoSource(input: "/a.mp4"), 0)
    # A player's are its own, whatever a still asked.
    check decodeArgs(camera, 320, 180, vfFill, vpGray, 0, 30, loopFile = false, threads = 0).has("-timeout", "15000000")

  test "ffprobe's answer: a phone's turned video is tall, a stream has no duration":
    let phone = parseProbe("""{"streams": [{"codec_name": "h264", "width": 1920, "height": 1080,
      "avg_frame_rate": "30/1", "r_frame_rate": "30/1", "side_data_list": [{"rotation": -90}]}],
      "format": {"duration": "12.48"}}""")
    check phone.ok
    check phone.width == 1080 and phone.height == 1920
    check phone.fps == 30 and phone.codec == "h264"
    check phone.duration > 12.4 and phone.duration < 12.5
    let stream = parseProbe("""{"streams": [{"codec_name": "h264", "width": 640, "height": 360,
      "avg_frame_rate": "0/0", "r_frame_rate": "25/1"}], "format": {}}""")
    check stream.ok and stream.duration < 0 and stream.fps == 25
    check not parseProbe("""{"streams": [], "format": {"duration": "3"}}""").ok
    check not parseProbe("not json").ok

  test "one read: the probe says whether there is a sound, and its first picture whatever comes first":
    let film = parseProbe("""{"streams": [{"codec_type": "audio", "codec_name": "aac"},
      {"codec_type": "video", "codec_name": "h264", "width": 1280, "height": 720,
      "avg_frame_rate": "25/1", "r_frame_rate": "25/1"}], "format": {"duration": "60"}}""")
    check film.ok and film.audio and film.codec == "h264" and film.width == 1280
    let tagged = parseProbe("""{"streams": [{"codec_type": "video", "codec_name": "h264", "width": 64,
      "height": 64, "avg_frame_rate": "25/1"}], "format": {"duration": "1", "tags": {"TITLE": "A film",
      "artist": "Somebody", "encoder": "x"}}}""")
    check tagged.title == "A film" and tagged.artist == "Somebody"
    let silent = parseProbe("""{"streams": [{"codec_type": "video", "codec_name": "vp9", "width": 640,
      "height": 360, "avg_frame_rate": "30/1", "r_frame_rate": "30/1"}], "format": {"duration": "4"}}""")
    check silent.ok and not silent.audio
    check not parseProbe("""{"streams": [{"codec_type": "audio", "codec_name": "mp3"}], "format": {}}""").ok
    check "codec_type" in probeArgs(VideoSource(input: "/a.mp4")).join(" ")
    check "-select_streams" notin probeArgs(VideoSource(input: "/a.mp4"))

  test "one read: the sound is a second output of the ffmpeg that reads the video":
    let file = VideoSource(input: "/srv/assets/videos/a.mp4")
    check soundOutputArgs(7) == @["-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "2", "-ar", "48000",
      "-f", "s16le", "pipe:7"]
    # The VideoCore's paths: the packets as before, the sound beside them.
    let isp = demuxArgs(file, 12.5, loopFile = false, soundFd = 5)
    check isp.has("-f", "h264") and isp[isp.find("-f") + 2] == "pipe:1"
    check isp[^1] == "pipe:5" and isp.has("-map", "0:a:0")
    check "pipe:5" notin demuxArgs(file, 12.5, loopFile = false).join(" ")
    # A decode: one ffmpeg reads (its picture's packets as NUT, the source's
    # own times from 0), the other decodes them from its stdin and starts the
    # picture where the sound starts.
    let reads = relayDemuxArgs(file, 12.5, loopFile = true, soundFd = 6)
    check reads.has("-ss", "12.500") and reads.has("-stream_loop", "-1")
    check reads.find("-copyts") < reads.find("-i") and reads.find("-start_at_zero") < reads.find("-i")
    check reads.has("-c:v", "copy") and reads.has("-f", "nut") and reads.has("-map", "0:v:0")
    check reads[reads.find("-f") + 2] == "pipe:1" and reads[^1] == "pipe:6"
    check reads.has("-protocol_whitelist", "file")
    let decodes = decodeArgs(file, 800, 480, vfContain, vpRgb565, 12.5, 25, loopFile = true, threads = 3,
      fromPipe = true)
    check decodes.has("-f", "nut") and decodes.has("-i", "pipe:0") and "-copyts" in decodes
    check "-ss" notin decodes and "-stream_loop" notin decodes and "-nostdin" notin decodes
    check decodes.has("-protocol_whitelist", "pipe") and decodes.has("-an", "-sn")
    check decodes[decodes.find("-vf") + 1].startsWith("fps=25:start_time=12.500,scale=800:480")
    let plane = decodeArgs(file, 800, 480, vfContain, vpRgb565, 0, 25, loopFile = false, threads = 3,
      srcWidth = 1920, srcHeight = 1080, plane = true, fromPipe = true)
    check plane[plane.find("-vf") + 1].startsWith("fps=25:start_time=0.000,")
    check plane.has("-pix_fmt", "yuv420p")

  test "the next render: on time for a decoded frame, a frame away while the decoder is behind":
    # A frame in the ring due in 20 ms, renders coming 5 ms late: asked for in 15.
    check abs(renderWait(0.020, 1 / 30, 0.005, decoded = true) - 0.015) < 1e-9
    # One overdue: now (the floor).
    check renderWait(-0.1, 1 / 30, 0.0, decoded = true) == 0.002
    # Nothing decoded (a Pi Zero decoding 720p at 3 frames a second, renders
    # 50 ms late): a frame from now, not back to back, or the render loop takes
    # the core the decoder needs.
    check abs(renderWait(0, 1 / 30, 0.05, decoded = false) - 1 / 30) < 1e-9
    check renderWait(0, 0.05, 0.05, decoded = false) == 0.05
    # The decoder makes a frame in 0.7 s and its last came 0.2 s ago: in 0.5 s,
    # not every frame period in between.
    check abs(renderWait(0, 1 / 30, 0.05, decoded = false, madeIn = 0.5) - 0.5) < 1e-9
    # Overdue already: every frame until it comes; a stalled stream: a second at most.
    check abs(renderWait(0, 1 / 30, 0.05, decoded = false, madeIn = -0.3) - 1 / 30) < 1e-9
    check renderWait(0, 1 / 30, 0.0, decoded = false, madeIn = 6.0) == 1.0

  test "a camera's next render is when its next frame should be in":
    # A render took 26 of the 40 ms since the last frame: 14 to go.
    check abs(cameraWait(0.026, 0.040, waiting = false) - 0.014) < 1e-9
    # A frame there already, or due any moment: soon, never back to back.
    check cameraWait(0.010, 0.040, waiting = true) == 0.010
    check cameraWait(0.050, 0.040, waiting = false) == 0.010
    # A camera that stopped: once a frame.
    check cameraWait(3.0, 0.040, waiting = false) == 0.040

  test "hardware: the Pi's V4L2 decoder, else VA-API, else ffmpeg's own":
    let pi = DecodeCaps(v4l2Decoders: @["h264_v4l2m2m", "mpeg2_v4l2m2m"])
    check pickDecode("h264", pi, fast = false, software = false).decoder == "h264_v4l2m2m"
    check pickDecode("mpeg2video", pi, fast = false, software = false).decoder == "mpeg2_v4l2m2m"
    # No hardware for it (HEVC on a Pi's VideoCore), or it failed before: ffmpeg's own.
    check decodeName(pickDecode("hevc", pi, fast = false, software = false)) == "software"
    check decodeName(pickDecode("h264", pi, fast = false, software = true)) == "software"
    let intel = DecodeCaps(vaapi: true)
    check pickDecode("hevc", intel, fast = false, software = false).hwaccel == "vaapi"
    check decodeName(pickDecode("mpeg4", intel, fast = false, software = false)) == "software"
    check decodeName(pickDecode("h264", DecodeCaps(), fast = false, software = false)) == "software"
    # What each puts on ffmpeg's line, before -i.
    let source = VideoSource(input: "/a.mp4")
    let onPi = decodeArgs(source, 320, 180, vfContain, vpRgb565, 0, 30, loopFile = true, threads = 3,
      decode = pickDecode("h264", pi, fast = false, software = false))
    check onPi.has("-c:v", "h264_v4l2m2m")
    check "-threads" notin onPi # the VideoCore's work, not the cores'
    check onPi.find("-c:v") < onPi.find("-i")
    # The decoder's own buffers, fewer than ffmpeg's 16 + 20: a 1080p one is
    # 3 MB of CMA each, which the other players and the display share.
    check onPi.has("-num_output_buffers", $V4l2OutputBuffers)
    check onPi.has("-num_capture_buffers", $V4l2CaptureBuffers)
    check onPi.find("-num_capture_buffers") < onPi.find("-i")
    let onIntel = decodeArgs(source, 320, 180, vfContain, vpRgba, 0, 30, loopFile = true, threads = 3,
      decode = pickDecode("h264", intel, fast = false, software = false))
    check onIntel.has("-hwaccel", "vaapi") and onIntel.has("-threads", "3")
    check "-hwaccel_output_format" notin onIntel # frames back in memory for the scaler
    # A decoder that is behind: no loop filter, the scaler's fast bilinear.
    let behind = decodeArgs(source, 320, 180, vfCover, vpRgba, 0, 30, loopFile = true, threads = 0,
      decode = pickDecode("h264", DecodeCaps(), fast = true, software = false))
    check behind.has("-skip_loop_filter", "all") and behind.has("-flags2", "fast")
    check behind.find("-skip_loop_filter") < behind.find("-i")
    check "flags=fast_bilinear" in behind[behind.find("-vf") + 1]
    let plain = decodeArgs(source, 320, 180, vfCover, vpRgba, 0, 30, loopFile = true, threads = 0)
    check "flags=bilinear" in plain[plain.find("-vf") + 1]
    check "-skip_loop_filter" notin plain
    check "-num_capture_buffers" notin plain and "-num_capture_buffers" notin onIntel

  test "a hardware decoder that cannot take a video now is told from one that cannot decode it":
    # What ffmpeg 6.1 said on a Pi Zero W whose CMA was taken (2026-11-24).
    let short = "[h264_v4l2m2m @ 0x1d31e50] output VIDIOC_REQBUFS failed: Cannot allocate memory\n" &
      "[h264_v4l2m2m @ 0x1d31e50] no v4l2 output context's buffers\n" &
      "[h264_v4l2m2m @ 0x1d31e50] can't configure decoder\n" &
      "[vist#0:0/h264 @ 0x1d04fd0] Error while opening decoder: Inappropriate ioctl for device\n" &
      "[vost#0:0/rawvideo @ 0x1d3c910] Error initializing a simple filtergraph\n" &
      "Error opening output file -.\n"
    check hardwareBusy(short)
    # ... and with its VideoCore busy with two other videos (the kernel: "failed
    # to create component ril.video_decode").
    check hardwareBusy("[h264_v4l2m2m @ 0x7400e0] output VIDIOC_REQBUFS failed: Invalid argument\n" &
      "[h264_v4l2m2m @ 0x7400e0] no v4l2 output context's buffers\n")
    # A machine without the device: the hardware's fault.
    check not hardwareBusy("[h264_v4l2m2m @ 0x1] Could not find a valid device\n" &
      "[vist#0:0/h264 @ 0x2] Error while opening decoder: No such file or directory")
    check not hardwareBusy("")

  test "a slow decoder's start: the keyframe before, as ffprobe says":
    let args = keyframeArgs(VideoSource(input: "/a.mp4"), 15.8)
    check args.has("-read_intervals", "15.800%+#1")
    check args.has("-show_entries", "packet=pts_time")
    check args.has("-protocol_whitelist", "file")
    check args[^1] == "/a.mp4"
    check parseKeyframe("8.333333\n", 15.8) == 8.333333
    check parseKeyframe("8.333333,\n", 15.8) == 8.333333
    check parseKeyframe("", 15.8) == 15.8 # nothing read: where it was asked
    check parseKeyframe("16.666667\n", 15.8) == 15.8 # after it: no
    check parseKeyframe("N/A\n", 15.8) == 15.8

  test "what ffmpeg says it has":
    let decoders = """Decoders:
 V..... = Video
 ------
 V....D h264                 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10
 V..... h264_v4l2m2m         V4L2 mem2mem H.264 decoder wrapper (codec h264)
 V..... mpeg2_v4l2m2m        V4L2 mem2mem MPEG2 decoder wrapper (codec mpeg2video)
 A....D aac                  AAC (Advanced Audio Coding)"""
    check parseDecoderList(decoders) == @["h264_v4l2m2m", "mpeg2_v4l2m2m"]
    check parseHwaccels("Hardware acceleration methods:\nvdpau\ncuda\nvaapi\n\n") == @["vdpau", "cuda", "vaapi"]
    check parseHwaccels("") == newSeq[string]()

  test "ffmpeg's reason, not its afterwords, the source's password left out":
    let said = "[in#0 @ 0x55aa] Error opening input: Connection refused\n" &
      "rtsp://admin:hunter2@10.0.0.5/stream: Connection refused\n" &
      "Error opening input files: Connection refused\n" &
      "[out#0/rawvideo @ 0x5811343f7e80] Nothing was written into output file, because at least one of its streams received no packets.\n"
    let reason = cleaned(said, "rtsp://10.0.0.5", "rtsp://admin:hunter2@10.0.0.5/stream")
    check reason == "rtsp://10.0.0.5: Connection refused"
    check "hunter2" notin reason
    check cleaned("[out#0/rawvideo @ 0x1] Nothing was written into output file", "", "") ==
      "Nothing was written into output file"
    check cleaned("", "", "") == ""
