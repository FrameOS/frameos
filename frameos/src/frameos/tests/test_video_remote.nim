## The video the browser's page plays (frameos/video_remote.nim).
import std/[json, unittest]
import pixie
import ../types
import ../video_remote

suite "video the page plays":
  setup:
    remoteVideoStart(true)
  teardown:
    remoteVideoStart(false)

  test "off until the page says it plays":
    check remoteVideoOn()
    remoteVideoStart(false)
    check not remoteVideoOn()

  test "what plays: the box, a seek, and paused once nobody draws it":
    let video = newRemoteVideo("https://example.com/a.mp4", nil, start = 3)
    check remoteVideoPlays(100)[0]["width"].getInt() == 0
    video.take(320, 200, rfCover, 100)
    video.seek(12.5)
    let play = remoteVideoPlays(101)[0]
    check play["src"].getStr() == "https://example.com/a.mp4"
    check play["width"].getInt() == 320 and play["height"].getInt() == 200
    check play["fit"].getStr() == "cover"
    check play["seeks"].getInt() == 1 and play["seekTo"].getFloat() == 12.5
    check not play["paused"].getBool()
    check remoteVideoPlays(110)[0]["paused"].getBool()
    video.close()
    check remoteVideoPlays(110).len == 0

  test "a frame is its picture, a report its state":
    let video = newRemoteVideo("/srv/assets/a.mp4", nil)
    check video.shownState() == "loading" and video.shownImage() == video.placeholder
    var pixels = newSeq[ColorRGBX](4 * 2)
    pixels[0] = rgbx(10, 20, 30, 255)
    check remoteVideoFrame(video.id, 4, 2, addr pixels[0], 1.5)
    check video.image.width == 4 and video.image.data[0] == rgbx(10, 20, 30, 255)
    check remoteVideoHeard(%*[{"id": video.id, "state": "playing", "seeks": 0, "time": 1.5,
      "duration": 12, "width": 640, "height": 360, "error": ""}])
    check video.shownState() == "playing" and video.duration == 12 and video.srcWidth == 640
    # Nothing new: no render for it.
    check not remoteVideoHeard(%*[{"id": video.id, "state": "playing", "seeks": 0, "time": 2,
      "duration": 12, "width": 640, "height": 360, "error": ""}])
    # Said before the page heard of the seek: the seek stands.
    video.seek(9)
    discard remoteVideoHeard(%*[{"id": video.id, "state": "ended", "seeks": 0, "time": 12, "duration": nil,
      "width": 640, "height": 360, "error": ""}])
    check video.time == 9 and video.shownState() == "playing" and video.duration == 0

  test "what is no frame of one is refused":
    let video = newRemoteVideo("/srv/assets/a.mp4", nil)
    var pixel = rgbx(0, 0, 0, 255)
    check not remoteVideoFrame(video.id + 1, 1, 1, addr pixel, 0)
    check not remoteVideoFrame(video.id, 0, 1, addr pixel, 0)
    check not remoteVideoFrame(video.id, MaxRemoteEdge + 1, 1, addr pixel, 0)
    check not remoteVideoFrame(video.id, 1, 1, nil, 0)
    check not remoteVideoHeard(%*{"id": video.id})
