import json
import base64
import times
import std/[os, strformat, strutils, tables]
import std/locks
import pixie
import frameos/utils/image
import checksums/md5
import mummy
import mummy/routers
import httpcore
import ../auth
import ../api
import ../state
import ./common
import frameos/channels
import frameos/scene_image_store
import frameos/utils/temp_dir

# mummy buffers whole responses in RAM, and assets can include multi-hundred
# MB videos: serving one of those would blow straight through MemoryMax and
# OOM-kill the service. Refuse anything bigger than this.
const MaxAssetDownloadBytes* = 50 * 1024 * 1024

# Asset thumbnails. Longest edge, and the cache filename/content type that go
# with it. PNG because Pixie decodes eleven formats and encodes no JPEG; the
# alternative was keeping the ImageMagick `convert` shell-out this replaced,
# and ImageMagick is on no image FrameOS ships any more — which made every
# thumbnail on a Buildroot frame a 500, in the admin panel, the backend's
# frame API and the cloud's asset browser alike.
const
  ThumbnailMaxEdge* = 320
  ThumbnailFileSuffix* = ".320x320.png"
  ThumbnailContentType* = "image/png"

proc contentTypeForAsset*(path: string): string =
  if path.endsWith(".css"):
    "text/css"
  elif path.endsWith(".js"):
    "application/javascript"
  elif path.endsWith(".svg"):
    "image/svg+xml"
  elif path.endsWith(".png"):
    "image/png"
  elif path.endsWith(".woff2"):
    "font/woff2"
  elif path.endsWith(".woff"):
    "font/woff"
  elif path.endsWith(".ttf"):
    "font/ttf"
  else:
    "application/octet-stream"

proc configuredAssetsPath*(): string =
  let assetsPath = liveConfigValue(assetsPath)
  normalizedPath(if assetsPath.len > 0: assetsPath else: "/srv/assets")

when defined(posix) and not defined(frameosEmbedded) and not defined(frameosWasm):
  import std/posix

proc uploadChunkTempRoot(): string =
  normalizedPath(frameosTempDir() / "frameos-upload-chunks")

# Part files are named by a keyed hash of the upload id, not by the id
# itself: the id is the client's (the admin SPA's, the hub's), so on a shared
# /tmp another local account could predict a name and plant a file or a
# symlink there before the upload begins. The key is per process; an upload
# a restart interrupts starts over (a local one is a single browser session,
# a cloud one answers "chunk_gap" and the sender restarts at offset 0).
let uploadPartNameKey = secureRandomToken()

proc ensureUploadChunkTempRoot(): string =
  ## The parts directory belongs to this runtime: a real directory (not a
  ## symlink), owned by this user, mode 0700. A directory someone else made
  ## first is refused rather than written into.
  let root = uploadChunkTempRoot()
  when defined(posix) and not defined(frameosEmbedded) and not defined(frameosWasm):
    if posix.mkdir(root.cstring, Mode(0o700)) != 0 and errno != EEXIST:
      raiseOSError(osLastError(), root)
    var info: Stat
    if lstat(root.cstring, info) != 0:
      raiseOSError(osLastError(), root)
    if not S_ISDIR(info.st_mode) or info.st_uid != getuid():
      raise newException(IOError, "Upload directory is not this runtime's own: " & root)
    if (info.st_mode.cint and 0o077) != 0 and chmod(root.cstring, Mode(0o700)) != 0:
      raiseOSError(osLastError(), root)
  else:
    createDir(root)
  root

# Bounds on the unfinished-upload parts (local chunked uploads and the
# cloud's offset-addressed ones alike) that sit under uploadChunkTempRoot.
const
  # Parts left behind by an upload that never completed (the browser tab was
  # closed, the provider gave up, the link died mid-file) are swept once older
  # than this: on every hub session start, and whenever a new upload begins.
  # Long enough for a slow link to finish a big file; short enough that a dead
  # upload does not hold disk for a day.
  CloudUploadPartMaxAgeSeconds* = 6 * 60 * 60
  UploadPartMaxAgeSeconds* = CloudUploadPartMaxAgeSeconds
  # All parts together may not exceed this; the temp root is often tmpfs, so
  # "the disk" is the frame's RAM. Big enough for a video asset in flight.
  MaxUploadPartsTotalBytes* = 1024 * 1024 * 1024

proc withinBasePath*(path, basePath: string): bool =
  let normalizedTargetPath = normalizedPath(path)
  let normalizedBasePath = normalizedPath(basePath)
  return normalizedTargetPath == normalizedBasePath or normalizedTargetPath.startsWith(normalizedBasePath & DirSep)

proc sanitizeAssetComponent(value: string, fallback: string, allowDot = false): string =
  result = ""
  for ch in value:
    if ch.isAlphaNumeric() or ch in {'-', '_'} or (allowDot and ch == '.'):
      result.add(ch)
    else:
      result.add('_')
  result = result.strip(chars = {'_', '.'})
  if result.len == 0:
    result = fallback

proc sanitizeAssetExtension(value: string): string =
  result = ""
  for ch in value:
    if ch == '.' or ch.isAlphaNumeric():
      result.add(ch)
  if result.len > 0 and not result.startsWith("."):
    result = "." & result

proc sanitizeUploadId(uploadId: string): string =
  let safeId = sanitizeAssetComponent(uploadId, "")
  if safeId.len == 0:
    raise newException(ValueError, "Missing upload id")
  safeId

proc uploadPartFileName(prefix, uploadId: string): string =
  let safeId = sanitizeUploadId(uploadId)
  {.gcsafe.}:
    prefix & hmacSha256Hex(uploadPartNameKey, safeId)[0 ..< 32] & ".part"

proc uploadChunkTempPath(uploadId: string): string =
  normalizedPath(uploadChunkTempRoot() / uploadPartFileName("", uploadId))

proc realPathWithin(fullPath, root: string): bool =
  ## The lexical check above says nothing about symlinks: a link planted
  ## inside the assets folder (a scene's JS can write there, a Samba share
  ## can too) pointed the admin routes anywhere on the disk. Resolve the
  ## deepest ancestor that exists — the target itself may be about to be
  ## created — and insist the real path is still under the real root. Same
  ## rule the JS runtime's asset guard applies (js_runtime/app_runtime.nim).
  when defined(frameosEmbedded) or defined(frameosWasm):
    true
  else:
    if not dirExists(root):
      return true
    try:
      let realRoot = expandFilename(root)
      var probe = fullPath
      while not (fileExists(probe) or dirExists(probe) or symlinkExists(probe)):
        let parent = probe.parentDir()
        if parent == probe or parent.len < root.len:
          return true
        probe = parent
      let realProbe = expandFilename(probe)
      realProbe == realRoot or realProbe.startsWith(realRoot & DirSep)
    except CatchableError:
      # A dangling link, or a component we cannot stat: not ours to touch.
      false

proc resolveAssetPath*(path: string, allowRoot = false): string =
  let assetsPath = configuredAssetsPath()
  let stripped = path.strip()
  # A NUL byte ends the C string every stat/unlink/rmdir underneath sees:
  # `path=%00` normalised to "<root>/\0", passed the lexical checks below as
  # a child of the root, and removeDir() then emptied the root itself. No
  # legitimate asset name carries a control character, so refuse them all
  # before any path arithmetic.
  for ch in stripped:
    if ch < ' ' or ch == '\127':
      raise newException(ValueError, "Invalid asset path")
  if stripped.len == 0:
    if allowRoot:
      return assetsPath
    raise newException(ValueError, "Path is required")

  var relPath = stripped
  while relPath.startsWith("./"):
    relPath = relPath[2 .. ^1]
  while relPath.startsWith("/"):
    relPath = relPath[1 .. ^1]

  let fullPath = normalizedPath(assetsPath / relPath)
  if not withinBasePath(fullPath, assetsPath):
    raise newException(ValueError, "Invalid asset path")
  if not allowRoot and fullPath == assetsPath:
    raise newException(ValueError, "Path is required")
  if not realPathWithin(fullPath, assetsPath):
    raise newException(ValueError, "Invalid asset path")
  fullPath

proc relativeAssetPath*(path: string): string =
  let assetsPath = configuredAssetsPath()
  let fullPath = normalizedPath(path)
  if fullPath == assetsPath:
    ""
  else:
    fullPath[(assetsPath.len + 1) .. ^1]

proc resolveAssetUploadPath(subdir: string, filename: string): string =
  let safeFilename = sanitizeAssetComponent(extractFilename(filename), "uploaded_file", allowDot = true)
  if subdir.strip().len == 0:
    resolveAssetPath(safeFilename)
  else:
    resolveAssetPath(subdir / safeFilename)

proc contentTypeForFilePath*(path: string): string =
  let lowerPath = path.toLowerAscii()
  if lowerPath.endsWith(".png"):
    return "image/png"
  if lowerPath.endsWith(".jpg") or lowerPath.endsWith(".jpeg"):
    return "image/jpeg"
  if lowerPath.endsWith(".webp"):
    return "image/webp"
  if lowerPath.endsWith(".gif"):
    return "image/gif"
  if lowerPath.endsWith(".svg"):
    return "image/svg+xml"
  contentTypeForAsset(lowerPath)

# Content types a browser would EXECUTE if it opened the URL directly: a
# scripted SVG, a script, a stylesheet, a page. Assets are scene-writable (a
# store scene may save whatever it likes under /srv/assets — js.assetSandbox
# defaults to frame-wide), so one of these opened from the admin origin would
# run same-origin with the admin cookie. They go out as downloads.
proc isActiveContentType*(contentType: string): bool =
  let lower = contentType.toLowerAscii()
  lower.startsWith("text/html") or lower.startsWith("application/xhtml") or
    lower.startsWith("image/svg") or lower.startsWith("application/javascript") or
    lower.startsWith("text/javascript") or lower.startsWith("text/css") or
    lower.startsWith("text/xml") or lower.startsWith("application/xml")

# Headers for any asset body handed to a browser from this origin: no
# sniffing (an "octet-stream" that looks like HTML stays octet-stream), no
# script/style/frame ancestry even if something does render it, and the
# active types above as attachments.
proc setInertAssetHeaders*(headers: var mummy.HttpHeaders, contentType: string, path: string) =
  headers["Content-Type"] = contentType
  headers["X-Content-Type-Options"] = "nosniff"
  headers["Content-Security-Policy"] = "default-src 'none'; sandbox"
  if isActiveContentType(contentType):
    headers["Content-Disposition"] = "attachment; filename=\"" &
      lastPathPart(path).multiReplace(("\"", "_"), ("\\", "_"), ("\r", "_"), ("\n", "_")) & "\""

proc assetPayloadForPath*(path: string): JsonNode =
  let fullPath = normalizedPath(path)
  let isDir = dirExists(fullPath)
  let info = getFileInfo(fullPath)
  %*{
    "path": fullPath,
    "size": if isDir: BiggestInt(0) else: info.size,
    "mtime": info.lastWriteTime.toUnix(),
    "is_dir": isDir,
  }

proc decodeDataUrlPayload*(value: string): string =
  let commaIndex = value.find(',')
  if commaIndex < 0:
    raise newException(ValueError, "Invalid upload payload")
  let header = value[0 ..< commaIndex]
  if ";base64" notin header:
    raise newException(ValueError, "Invalid upload payload")
  decode(value[(commaIndex + 1) .. ^1])

proc saveAssetUploadPayload*(subdir: string, filename: string, data: string): JsonNode =
  let targetPath = resolveAssetUploadPath(subdir, filename)
  createDir(parentDir(targetPath))
  writeFile(targetPath, data)
  assetPayloadForPath(targetPath)

proc saveUploadedImagePayload*(filename: string, data: string): JsonNode =
  let originalName = extractFilename(if filename.strip().len > 0: filename else: "image")
  let (_, name, ext) = splitFile(originalName)
  let safeBase = sanitizeAssetComponent(name, "image")
  let safeExt = sanitizeAssetExtension(ext)
  let hashedFilename = &"{safeBase}.{getMD5(data)}{safeExt}"
  let targetPath = resolveAssetPath("uploads" / hashedFilename)
  createDir(parentDir(targetPath))
  let uploaded = not fileExists(targetPath)
  if uploaded:
    writeFile(targetPath, data)
  %*{
    "path": relativeAssetPath(targetPath),
    "filename": hashedFilename,
    "size": data.len,
    "uploaded": uploaded,
  }

proc createAssetDirectory*(path: string) =
  createDir(resolveAssetPath(path))

proc isUploadPartName(fileName: string): bool =
  fileName.endsWith(".part")

proc cleanupStaleAssetUploadChunks*(maxAgeSeconds = UploadPartMaxAgeSeconds) =
  ## Delete upload parts nobody has touched for `maxAgeSeconds` — local
  ## `<id>.part` and cloud `cloud-<id>.part` alike (the sweep used to match
  ## only the cloud's, so a local upload abandoned mid-way stayed forever).
  let root = uploadChunkTempRoot()
  if not dirExists(root):
    return
  let cutoff = getTime() - initDuration(seconds = maxAgeSeconds)
  for kind, filePath in walkDir(root):
    if kind != pcFile or not isUploadPartName(extractFilename(filePath)):
      continue
    try:
      if getFileInfo(filePath).lastWriteTime < cutoff:
        removeFile(filePath)
    except CatchableError:
      discard

proc uploadPartsTotalBytes(root: string, excluding: string): BiggestInt =
  ## Bytes held by every part other than `excluding` (whose own size the
  ## caller accounts for separately: it is about to be rewritten or grown).
  if not dirExists(root):
    return 0
  for kind, filePath in walkDir(root):
    if kind != pcFile or not isUploadPartName(extractFilename(filePath)):
      continue
    if normalizedPath(filePath) == excluding:
      continue
    try:
      result += getFileSize(filePath)
    except CatchableError:
      discard

proc reserveUploadPartBytes(partPath: string, partBytesAfterWrite: BiggestInt,
                            maxTotalBytes = MaxUploadPartsTotalBytes) =
  ## Refuse a chunk that would push the unfinished uploads past the
  ## cumulative cap. Sweeps first, so parts a dead upload left behind do not
  ## count against a live one.
  cleanupStaleAssetUploadChunks()
  let others = uploadPartsTotalBytes(parentDir(partPath), partPath)
  if others + partBytesAfterWrite > maxTotalBytes:
    raise newException(ValueError, "Upload storage is full: too many unfinished uploads")

proc appendUploadChunk*(uploadId: string, chunkIndex: int, data: string,
                        maxTotalBytes = MaxUploadPartsTotalBytes) =
  let tempPath = uploadChunkTempPath(uploadId)
  discard ensureUploadChunkTempRoot()
  let restart = chunkIndex <= 0
  let existing = if restart or not fileExists(tempPath): 0.BiggestInt else: getFileSize(tempPath)
  reserveUploadPartBytes(tempPath, existing + data.len.BiggestInt, maxTotalBytes)
  var fileHandle = open(tempPath, if restart: fmWrite else: fmAppend)
  try:
    fileHandle.write(data)
  finally:
    fileHandle.close()

proc discardUploadChunk*(uploadId: string) =
  let tempPath = uploadChunkTempPath(uploadId)
  if fileExists(tempPath):
    removeFile(tempPath)

# ---------------------------------------------------------------------------
# Offset-addressed chunked uploads (the cloud's `asset_put_chunk` verb).
#
# appendUploadChunk above appends blindly, which is what the local admin's
# per-request uploads want and exactly what a retried chunk must not do:
# hub delivery is at-least-once, so a chunk can arrive twice. These parts
# are addressed by offset instead — offset 0 starts the part, a later chunk
# must land at or before the part's current end (a hole means an earlier
# chunk was lost and the sender restarts: "chunk_gap"), and a resent chunk
# overwrites itself. Same idea as the ESP32's fos_assets_chunk_begin.
# ---------------------------------------------------------------------------

proc cloudUploadPartPath(uploadId: string): string =
  normalizedPath(uploadChunkTempRoot() / uploadPartFileName("cloud-", uploadId))

proc writeAssetUploadChunk*(uploadId: string, offset: BiggestInt, data: string): BiggestInt =
  ## Write `data` at `offset` into the upload's part file and return the
  ## part's size afterwards. Raises ValueError("chunk_gap") when `offset` lies
  ## past what has landed so far.
  let partPath = cloudUploadPartPath(uploadId)
  discard ensureUploadChunkTempRoot()
  if offset <= 0:
    # First (or restarted) chunk: whatever was there is a previous attempt.
    reserveUploadPartBytes(partPath, data.len.BiggestInt)
    writeFile(partPath, data)
    return data.len.BiggestInt
  if not fileExists(partPath) or getFileSize(partPath) < offset:
    raise newException(ValueError, "chunk_gap")
  reserveUploadPartBytes(partPath, max(getFileSize(partPath), offset + data.len.BiggestInt))
  var fileHandle = open(partPath, fmReadWriteExisting)
  try:
    fileHandle.setFilePos(offset)
    fileHandle.write(data)
  finally:
    fileHandle.close()
  getFileSize(partPath)

proc movePartIntoAssets(partPath: string, subdir: string, filename: string): JsonNode =
  ## Move a finished part to its place inside the assets directory,
  ## sanitizing the filename exactly like a single-shot upload. A part whose
  ## destination is refused is deleted: it can never be finished, so leaving
  ## it would only wait for the sweep.
  try:
    let targetPath = resolveAssetUploadPath(subdir, filename)
    createDir(parentDir(targetPath))
    if dirExists(targetPath):
      raise newException(ValueError, "Invalid asset path")
    if fileExists(targetPath):
      removeFile(targetPath)
    moveFile(partPath, targetPath)
    assetPayloadForPath(targetPath)
  except CatchableError:
    try:
      if fileExists(partPath):
        removeFile(partPath)
    except CatchableError:
      discard
    raise

proc finishAssetUploadChunks*(uploadId: string, path: string): JsonNode =
  ## Move the finished part to `path` inside the assets directory, sanitizing
  ## the filename exactly like a single-shot upload. Returns the stored entry
  ## with an ABSOLUTE path (assetPayloadForPath); callers relativize.
  let partPath = cloudUploadPartPath(uploadId)
  if not fileExists(partPath):
    raise newException(OSError, "Upload not found")
  let (dir, name, ext) = splitFile(path)
  movePartIntoAssets(partPath, dir, name & ext)

proc discardAssetUploadChunks*(uploadId: string) =
  let partPath = cloudUploadPartPath(uploadId)
  if fileExists(partPath):
    removeFile(partPath)

proc finishChunkedAssetUpload*(uploadId: string, subdir: string, filename: string): JsonNode =
  let tempPath = uploadChunkTempPath(uploadId)
  if not fileExists(tempPath):
    raise newException(OSError, "Upload not found")
  movePartIntoAssets(tempPath, subdir, filename)

proc finishChunkedImageUpload*(uploadId: string, filename: string): JsonNode =
  let tempPath = uploadChunkTempPath(uploadId)
  if not fileExists(tempPath):
    raise newException(OSError, "Upload not found")
  try:
    saveUploadedImagePayload(filename, readFile(tempPath))
  finally:
    discardUploadChunk(uploadId)

proc deleteAssetEntry*(path: string) =
  let targetPath = resolveAssetPath(path)
  # Belt to the resolver's braces: whatever the resolver decided, the assets
  # root itself is never a deletable entry.
  if normalizedPath(targetPath) == configuredAssetsPath():
    raise newException(ValueError, "Path is required")
  if fileExists(targetPath):
    removeFile(targetPath)
  elif dirExists(targetPath):
    removeDir(targetPath)
  else:
    raise newException(OSError, "Asset not found")

proc renameAssetEntry*(srcPath: string, dstPath: string) =
  let sourcePath = resolveAssetPath(srcPath)
  let targetPath = resolveAssetPath(dstPath)
  if not fileExists(sourcePath) and not dirExists(sourcePath):
    raise newException(OSError, "Asset not found")
  createDir(parentDir(targetPath))
  if dirExists(sourcePath):
    moveDir(sourcePath, targetPath)
  else:
    moveFile(sourcePath, targetPath)

proc frameAssetsPayload*(): JsonNode =
  let assetsPath = configuredAssetsPath()
  var assets: seq[JsonNode] = @[]
  if not dirExists(assetsPath):
    return %*[]

  proc addAsset(path: string, kind: PathComponent) =
    if kind notin {pcDir, pcFile}:
      return
    try:
      let info = getFileInfo(path)
      assets.add(%*{
        "path": path,
        "size": if kind == pcFile: info.size else: BiggestInt(0),
        "mtime": info.lastWriteTime.toUnix(),
        "is_dir": kind == pcDir,
      })
    except CatchableError:
      discard

  for kind, path in walkDir(assetsPath, relative = false):
    if kind == pcDir:
      addAsset(path, kind)

  for filePath in walkDirRec(assetsPath, relative = false):
    addAsset(filePath, pcFile)

  return %*assets

proc frameAssetsFolderPayload*(folder: string): JsonNode =
  ## The direct children of one folder (`""` for the root), the shape the
  ## Assets panel loads a folder at a time with; absolute paths like the
  ## full listing. Raises ValueError for a path outside the assets root.
  let folderPath = resolveAssetPath(folder, allowRoot = true)
  var assets: seq[JsonNode] = @[]
  if not dirExists(folderPath):
    return %*[]
  for kind, path in walkDir(folderPath, relative = false):
    if kind notin {pcDir, pcFile}:
      continue
    try:
      let info = getFileInfo(path)
      assets.add(%*{
        "path": path,
        "size": if kind == pcFile: info.size else: BiggestInt(0),
        "mtime": info.lastWriteTime.toUnix(),
        "is_dir": kind == pcDir,
      })
    except CatchableError:
      discard
  return %*assets

proc writeThumbnail*(sourcePath, thumbPath: string) =
  ## Renders one cached thumbnail, in-process and inside the render memory
  ## budget: the decode is asked for no more than a thumbnail's worth of
  ## pixels up front, so a 40-megapixel photo never materialises full size to
  ## be thrown away a moment later. Writes via a temp file so a concurrent
  ## request for the same asset can never read a half-written cache entry.
  var image = readImageWithDisplayBounds(sourcePath,
    maxEdge = ThumbnailMaxEdge, maxPixels = ThumbnailMaxEdge * ThumbnailMaxEdge)
  # Fit inside the box, never crop, never upscale — `convert -thumbnail
  # 320x320` semantics. The bounded decode usually lands here already; a
  # format whose decoder cannot scale on the way in arrives full size.
  if image.width > ThumbnailMaxEdge or image.height > ThumbnailMaxEdge:
    let scale = min(ThumbnailMaxEdge / image.width, ThumbnailMaxEdge / image.height)
    image = image.resize(
      max(1, (image.width.float * scale).int),
      max(1, (image.height.float * scale).int))
  let tempPath = thumbPath & "." & $getThreadId() & ".tmp"
  writeFile(tempPath, image.encodeImage(PngFormat))
  moveFile(tempPath, thumbPath)

proc thumbnailPngFromBytes(content: string): string =
  ## `writeThumbnail` without a cache file: a scene snapshot lives in memory.
  var image = decodeImageBounded(content, ThumbnailMaxEdge, ThumbnailMaxEdge)
  if image.width > ThumbnailMaxEdge or image.height > ThumbnailMaxEdge:
    let scale = min(ThumbnailMaxEdge / image.width, ThumbnailMaxEdge / image.height)
    image = image.resize(
      max(1, (image.width.float * scale).int),
      max(1, (image.height.float * scale).int))
  image.encodeImage(PngFormat)

type MemoryThumbnail = object
  generation: string
  png: string
  seqNo: uint64 ## which write it was: the oldest goes first at the cap

const MaxMemoryThumbs* = 32
  ## One entry a scene snapshot (a few tens of KB each); a frame that has
  ## browsed hundreds of store scenes, or been moved to another card, would
  ## otherwise keep every path it ever thumbnailed.

var
  memoryThumbsLock: Lock
  memoryThumbs: Table[string, MemoryThumbnail]
  memoryThumbSeq: uint64
initLock(memoryThumbsLock)

proc memoryThumbPng(path, generation, png: string): string =
  ## The 320px PNG decoded once per snapshot, not once per request: the admin
  ## panel and the control planes ask for the same tile again and again, and
  ## a panel-size decode is a few hundred ms on a Pi Zero.
  withLock memoryThumbsLock:
    if memoryThumbs.hasKey(path) and memoryThumbs[path].generation == generation:
      return memoryThumbs[path].png
  result = thumbnailPngFromBytes(png)
  withLock memoryThumbsLock:
    inc memoryThumbSeq
    memoryThumbs[path] = MemoryThumbnail(generation: generation, png: result, seqNo: memoryThumbSeq)
    if memoryThumbs.len > MaxMemoryThumbs:
      var
        oldestKey = ""
        oldestSeq = high(uint64)
      for key, thumb in memoryThumbs:
        if thumb.seqNo < oldestSeq:
          oldestSeq = thumb.seqNo
          oldestKey = key
      if oldestKey.len > 0:
        memoryThumbs.del(oldestKey)

when defined(testing):
  proc memoryThumbPngForTest*(path, generation, png: string): string =
    memoryThumbPng(path, generation, png)

  proc memoryThumbsHeldForTest*(): int =
    withLock memoryThumbsLock:
      result = memoryThumbs.len

proc getAssetPayload*(path: string, thumb: bool): tuple[status: httpcore.HttpCode, headers: mummy.HttpHeaders, body: string] =
  let assetsPath = configuredAssetsPath()
  let relPath = path.strip()
  if relPath.len == 0:
    var headers: mummy.HttpHeaders
    headers["Content-Type"] = "application/json"
    return (Http400, headers, $(%*{"detail": "Path is required"}))

  let fullPath =
    try:
      resolveAssetPath(relPath)
    except ValueError:
      var headers: mummy.HttpHeaders
      headers["Content-Type"] = "application/json"
      return (Http400, headers, $(%*{"detail": "Invalid path"}))
  if not withinBasePath(fullPath, assetsPath):
    var headers: mummy.HttpHeaders
    headers["Content-Type"] = "application/json"
    return (Http400, headers, $(%*{"detail": "Invalid path"}))
  # A scene snapshot lives in memory (scene_image_store.nim); one an older
  # runtime left on the card is still read.
  let memoryPng = sceneImageMemoryPng(fullPath)
  if memoryPng.len == 0 and not fileExists(fullPath):
    var headers: mummy.HttpHeaders
    headers["Content-Type"] = "application/json"
    return (Http404, headers, $(%*{"detail": "Asset not found"}))

  if not thumb:
    var headers: mummy.HttpHeaders
    if memoryPng.len > 0:
      setInertAssetHeaders(headers, contentTypeForFilePath(fullPath), fullPath)
      return (Http200, headers, memoryPng)
    let fileSize = getFileSize(fullPath)
    if fileSize > MaxAssetDownloadBytes:
      headers["Content-Type"] = "application/json"
      return (Http413, headers, $(%*{
        "detail": &"Asset is {fileSize} bytes; downloads over this endpoint are capped at {MaxAssetDownloadBytes} bytes"
      }))
    setInertAssetHeaders(headers, contentTypeForFilePath(fullPath), fullPath)
    return (Http200, headers, readFile(fullPath))

  if memoryPng.len > 0:
    try:
      var headers: mummy.HttpHeaders
      setInertAssetHeaders(headers, ThumbnailContentType, fullPath)
      return (Http200, headers,
        memoryThumbPng(fullPath, sceneImageMemoryKey(fullPath), memoryPng))
    except CatchableError:
      # Not an image (a cover POSTed as junk): the bytes, as before.
      var headers: mummy.HttpHeaders
      setInertAssetHeaders(headers, contentTypeForFilePath(fullPath), fullPath)
      return (Http200, headers, memoryPng)

  # Cache key: the path names the entry, the size and mtime say which
  # contents it was rendered from. Keyed on the path alone, a replaced image
  # (same name, new file) served the old thumbnail forever.
  let pathKey = getMD5(fullPath)
  let stamp =
    try:
      let info = getFileInfo(fullPath)
      $info.size & "-" & $info.lastWriteTime.toUnix()
    except CatchableError:
      "0-0"
  let thumbRoot = assetsPath / ".thumbs"
  let thumbPath = normalizedPath(thumbRoot / (pathKey & "-" & stamp & ThumbnailFileSuffix))
  if not withinBasePath(thumbPath, thumbRoot):
    var headers: mummy.HttpHeaders
    headers["Content-Type"] = "application/json"
    return (Http400, headers, $(%*{"detail": "Invalid thumbnail path"}))

  try:
    if not fileExists(thumbPath):
      createDir(parentDir(thumbPath))
      # Thumbnails of earlier contents of this path are dead: evict them so
      # the cache holds one entry per asset, not one per replacement.
      for kind, cached in walkDir(thumbRoot):
        let name = extractFilename(cached)
        if kind == pcFile and name.startsWith(pathKey & "-") and name.endsWith(ThumbnailFileSuffix):
          try:
            removeFile(cached)
          except CatchableError:
            discard
      writeThumbnail(fullPath, thumbPath)
    var headers: mummy.HttpHeaders
    setInertAssetHeaders(headers, ThumbnailContentType, thumbPath)
    return (Http200, headers, readFile(thumbPath))
  except PixieError as e:
    # Pixie's messages describe the image format, never the filesystem.
    var headers: mummy.HttpHeaders
    headers["Content-Type"] = "application/json"
    return (Http500, headers, $(%*{"detail": "Failed to generate thumbnail", "error": e.msg}))
  except CatchableError as e:
    log(%*{"event": "assets:thumbnail:error", "path": relPath, "error": e.msg})
    var headers: mummy.HttpHeaders
    headers["Content-Type"] = "application/json"
    return (Http500, headers, $(%*{"detail": "Failed to fetch asset"}))

proc handleAssetsUpload*(request: Request) {.gcsafe.} =
  if not hasAdminAccess(request):
    request.respond(Http401, body = "Unauthorized")
    return
  {.gcsafe.}:
    if not requestedFrameMatches(request):
      request.respond(Http404, body = "Not found!")
    else:
      try:
        if request.queryParams.contains("upload_id"):
          let chunkIndex =
            try:
              parseInt(request.queryParams.getOrDefault("chunk_index", "0"))
            except ValueError:
              0
          appendUploadChunk(request.queryParams["upload_id"], chunkIndex, request.body)
          if request.queryParams.getOrDefault("complete", "") == "1":
            jsonResponse(
              request,
              Http200,
              finishChunkedAssetUpload(
                request.queryParams["upload_id"],
                request.queryParams.getOrDefault("path", ""),
                request.queryParams.getOrDefault("filename", "uploaded_file")
              )
            )
          else:
            jsonResponse(request, Http200, %*{"status": "partial"})
        else:
          let payload = parseJson(if request.body == "": "{}" else: request.body)
          let path = payload{"path"}.getStr("")
          let filename = payload{"filename"}.getStr("uploaded_file")
          let dataUrl = payload{"data_url"}.getStr("")
          if dataUrl.len == 0:
            jsonResponse(request, Http400, %*{"detail": "Missing upload payload"})
            return
          let asset = saveAssetUploadPayload(path, filename, decodeDataUrlPayload(dataUrl))
          jsonResponse(request, Http200, asset)
      except ValueError as e:
        jsonResponse(request, Http400, %*{"detail": e.msg})
      except OSError:
        jsonResponse(request, Http404, %*{"detail": "Upload not found"})
      except CatchableError as e:
        respondInternalError(request, "assets:upload:error", e, "Failed to store the upload")

proc handleAssetsMkdir*(request: Request) {.gcsafe.} =
  if not hasAdminAccess(request):
    request.respond(Http401, body = "Unauthorized")
    return
  {.gcsafe.}:
    if not requestedFrameMatches(request):
      request.respond(Http404, body = "Not found!")
    else:
      try:
        let params = parseUrlEncoded(request.body)
        createAssetDirectory(if params.hasKey("path"): params["path"] else: "")
        jsonResponse(request, Http200, %*{"message": "Created"})
      except ValueError as e:
        jsonResponse(request, Http400, %*{"detail": e.msg})
      except CatchableError as e:
        respondInternalError(request, "assets:mkdir:error", e, "Failed to create the directory")

proc handleAssetsDelete*(request: Request) {.gcsafe.} =
  if not hasAdminAccess(request):
    request.respond(Http401, body = "Unauthorized")
    return
  {.gcsafe.}:
    if not requestedFrameMatches(request):
      request.respond(Http404, body = "Not found!")
    else:
      try:
        let params = parseUrlEncoded(request.body)
        deleteAssetEntry(if params.hasKey("path"): params["path"] else: "")
        jsonResponse(request, Http200, %*{"message": "Deleted"})
      except ValueError as e:
        jsonResponse(request, Http400, %*{"detail": e.msg})
      except OSError:
        jsonResponse(request, Http404, %*{"detail": "Asset not found"})
      except CatchableError as e:
        respondInternalError(request, "assets:delete:error", e, "Failed to delete the asset")

proc handleAssetsRename*(request: Request) {.gcsafe.} =
  if not hasAdminAccess(request):
    request.respond(Http401, body = "Unauthorized")
    return
  {.gcsafe.}:
    if not requestedFrameMatches(request):
      request.respond(Http404, body = "Not found!")
    else:
      try:
        let params = parseUrlEncoded(request.body)
        renameAssetEntry(
          if params.hasKey("src"): params["src"] else: "",
          if params.hasKey("dst"): params["dst"] else: ""
        )
        jsonResponse(request, Http200, %*{"message": "Renamed"})
      except ValueError as e:
        jsonResponse(request, Http400, %*{"detail": e.msg})
      except OSError:
        jsonResponse(request, Http404, %*{"detail": "Asset not found"})
      except CatchableError as e:
        respondInternalError(request, "assets:rename:error", e, "Failed to rename the asset")


proc addAdminApiAssetRoutes*(router: var Router) =
  router.get("/api/admin/frames/@id/assets", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      request.respond(Http401, body = "Unauthorized")
      return
    {.gcsafe.}:
      if not requestedFrameMatches(request):
        request.respond(Http404, body = "Not found!")
      elif request.queryParams.contains("folder"):
        # One folder at a time (`folder=` names it, "" is the root): what
        # the Assets panel asks for, so a card with thousands of photos is
        # not walked whole on every visit.
        let folder = request.queryParams.getOrDefault("folder", "")
        try:
          jsonResponse(request, Http200, %*{"assets": frameAssetsFolderPayload(folder), "folder": folder})
        except ValueError as e:
          jsonResponse(request, Http400, %*{"detail": e.msg})
      else:
        jsonResponse(request, Http200, %*{"assets": frameAssetsPayload()})
  )

  router.get("/api/admin/frames/@id/asset", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      request.respond(Http401, body = "Unauthorized")
      return
    {.gcsafe.}:
      if not requestedFrameMatches(request):
        request.respond(Http404, body = "Not found!")
      else:
        let path = request.queryParams.getOrDefault("path", "")
        let thumb = request.queryParams.getOrDefault("thumb", "") == "1"
        let (status, headers, body) = getAssetPayload(path, thumb)
        request.respond(status, headers, body)
  )

  router.post("/api/admin/frames/@id/assets/upload", handleAssetsUpload)
  # Canonical frame API (docs/api-triality.md). Same handler, same
  # hasAdminAccess check the admin route makes — the two paths differ only
  # in name, so the shared frontend can call the canonical one on a Pi the
  # way it already does on the backend and the ESP32.
  router.post("/api/frames/@id/assets/upload", handleAssetsUpload)

  router.post("/api/admin/frames/@id/assets/upload_image", proc(request: Request) {.gcsafe.} =
    if not hasAdminAccess(request):
      request.respond(Http401, body = "Unauthorized")
      return
    {.gcsafe.}:
      if not requestedFrameMatches(request):
        request.respond(Http404, body = "Not found!")
      else:
        try:
          if request.queryParams.contains("upload_id"):
            let chunkIndex =
              try:
                parseInt(request.queryParams.getOrDefault("chunk_index", "0"))
              except ValueError:
                0
            appendUploadChunk(request.queryParams["upload_id"], chunkIndex, request.body)
            if request.queryParams.getOrDefault("complete", "") == "1":
              jsonResponse(
                request,
                Http200,
                finishChunkedImageUpload(
                  request.queryParams["upload_id"],
                  request.queryParams.getOrDefault("filename", "image")
                )
              )
            else:
              jsonResponse(request, Http200, %*{"status": "partial"})
          else:
            let payload = parseJson(if request.body == "": "{}" else: request.body)
            let filename = payload{"filename"}.getStr("image")
            let dataUrl = payload{"data_url"}.getStr("")
            if dataUrl.len == 0:
              jsonResponse(request, Http400, %*{"detail": "Missing upload payload"})
              return
            jsonResponse(request, Http200, saveUploadedImagePayload(filename, decodeDataUrlPayload(dataUrl)))
        except ValueError as e:
          jsonResponse(request, Http400, %*{"detail": e.msg})
        except OSError:
          jsonResponse(request, Http404, %*{"detail": "Upload not found"})
        except CatchableError as e:
          respondInternalError(request, "assets:uploadImage:error", e, "Failed to store the upload")
  )

  router.post("/api/admin/frames/@id/assets/mkdir", handleAssetsMkdir)
  # Canonical frame API (docs/api-triality.md). Same handler, same
  # hasAdminAccess check the admin route makes — the two paths differ only
  # in name, so the shared frontend can call the canonical one on a Pi the
  # way it already does on the backend and the ESP32.
  router.post("/api/frames/@id/assets/mkdir", handleAssetsMkdir)

  router.post("/api/admin/frames/@id/assets/delete", handleAssetsDelete)
  # Canonical frame API (docs/api-triality.md). Same handler, same
  # hasAdminAccess check the admin route makes — the two paths differ only
  # in name, so the shared frontend can call the canonical one on a Pi the
  # way it already does on the backend and the ESP32.
  router.post("/api/frames/@id/assets/delete", handleAssetsDelete)

  router.post("/api/admin/frames/@id/assets/rename", handleAssetsRename)
  # Canonical frame API (docs/api-triality.md). Same handler, same
  # hasAdminAccess check the admin route makes — the two paths differ only
  # in name, so the shared frontend can call the canonical one on a Pi the
  # way it already does on the backend and the ESP32.
  router.post("/api/frames/@id/assets/rename", handleAssetsRename)
