## The Split app's grid: its margins, gaps and ratios, a cell's size a whole
## number of pixels and the last one what is left. For the app
## (apps/render/split) and for `frameos.splitBox`, which hands a scene that is
## one app the same cells.
import strutils

type
  SplitGrid* = object
    rows*: int
    columns*: int
    gap*: string
    margin*: string
    widthRatios*: string
    heightRatios*: string

proc extractMargins*(marginString: string, scale = 1.0): (float, float, float, float) =
  ## The margins, each larger by the render scale (render_scale.nim).
  let
    margins = if marginString == "": @[] else: marginString.split(' ')
    marginTop = if margins.len > 0: parseFloat(margins[0]) * scale else: 0.0
    marginRight = if margins.len > 1: parseFloat(margins[1]) * scale else: marginTop
    marginBottom = if margins.len > 2: parseFloat(margins[2]) * scale else: marginTop
    marginLeft = if margins.len > 3: parseFloat(margins[3]) * scale else: marginRight
  result = (marginTop, marginRight, marginBottom, marginLeft)

proc extractGaps*(gapString: string, scale = 1.0): (float, float) =
  ## The gaps, each larger by the render scale (render_scale.nim).
  let
    gaps = if gapString == "": @[] else: gapString.split(' ')
    gapHorizontal = if gaps.len > 0: parseFloat(gaps[0]) * scale else: 0.0
    gapVertical = if gaps.len > 1: parseFloat(gaps[1]) * scale else: gapHorizontal
  result = (gapHorizontal, gapVertical)

proc extractRatios*(widthRatios: string, heightRatios: string, columns: int,
    rows: int): (seq[float], seq[float], float, float) =
  let
    widthRatios = if widthRatios == "": @[] else: widthRatios.split(' ')
    heightRatios = if heightRatios == "": @[] else: heightRatios.split(' ')

  var
    normalizedWidthRatios = newSeq[float](columns)
    normalizedHeightRatios = newSeq[float](rows)
    totalWidthRatio = 0.0
    totalHeightRatio = 0.0

  for i in 0..(columns-1):
    normalizedWidthRatios[i] = if widthRatios.len > 0: parseFloat(widthRatios[
        i mod widthRatios.len]) else: 1.0
    totalWidthRatio += normalizedWidthRatios[i]
  for i in 0..(rows-1):
    normalizedHeightRatios[i] = if heightRatios.len > 0: parseFloat(
        heightRatios[i mod heightRatios.len]) else: 1.0
    totalHeightRatio += normalizedHeightRatios[i]
  if totalWidthRatio == 0.0:
    for i in 0..(columns-1):
      normalizedWidthRatios[i] = 1.0
    totalWidthRatio = columns.toFloat
  if totalHeightRatio == 0.0:
    for i in 0..(rows-1):
      normalizedHeightRatios[i] = 1.0
    totalHeightRatio = rows.toFloat
  result = (normalizedWidthRatios, normalizedHeightRatios, totalWidthRatio, totalHeightRatio)

proc splitDimensions*(width: int, height: int, grid: SplitGrid, scale = 1.0): seq[(int, int)] =
  let
    rows = grid.rows
    columns = grid.columns

    (marginTop, marginRight, marginBottom, marginLeft) = extractMargins(grid.margin, scale)
    (gapHorizontal, gapVertical) = extractGaps(grid.gap, scale)

    imageWidth = width.toFloat - marginLeft - marginRight - (columns - 1).toFloat * gapHorizontal
    imageHeight = height.toFloat - marginTop - marginBottom - (rows - 1).toFloat * gapVertical

    (widthRatios, heightRatios, totalWidthRatio, totalHeightRatio) = extractRatios(
        grid.widthRatios, grid.heightRatios, columns, rows)

  var
    cellWidths, cellHeights: seq[int]

  var
    totalWidth: int = 0
    totalHeight: int = 0

  # Calculate cell dimensions
  for i in 0..(columns-1):
    let width: int = (imageWidth * widthRatios[i] / totalWidthRatio).toInt
    totalWidth += width
    cellWidths.add(width)
  for i in 0..(rows-1):
    let height: int = (imageHeight * heightRatios[i] / totalHeightRatio).toInt
    totalHeight += height
    cellHeights.add(height)

  # Adjust last cell dimensions to fill the image
  cellWidths[cellWidths.len - 1] = imageWidth.toInt - (totalWidth - cellWidths[cellWidths.len - 1])
  cellHeights[cellHeights.len - 1] = imageHeight.toInt - (totalHeight - cellHeights[cellHeights.len - 1])

  # Return cell dimensions as a sequence of tuples
  result = newSeq[(int, int)](rows * columns)
  for row in 0..<rows:
    for col in 0..<columns:
      result[row * columns + col] = (cellWidths[col], cellHeights[row])

proc splitCells*(width: int, height: int, grid: SplitGrid, scale = 1.0): seq[tuple[x, y, w, h: int]] =
  ## Where each cell lies in a `width` x `height` picture, row by row: the
  ## rectangle a cell's flow draws in. Margins, gaps and ratios are floats, so
  ## a cell can round to a rectangle a pixel outside the picture, and a view
  ## has to fit exactly: each is held inside it.
  let
    dims = splitDimensions(width, height, grid, scale)
    (marginTop, _, _, marginLeft) = extractMargins(grid.margin, scale)
    (gapHorizontal, gapVertical) = extractGaps(grid.gap, scale)
  var cellY = marginTop
  for row in 0 ..< grid.rows:
    var cellX = marginLeft
    for column in 0 ..< grid.columns:
      let (cellWidth, cellHeight) = dims[row * grid.columns + column]
      let x = clamp(cellX.toInt, 0, max(0, width - 1))
      let y = clamp(cellY.toInt, 0, max(0, height - 1))
      result.add (x, y, clamp(cellWidth, 1, width - x), clamp(cellHeight, 1, height - y))
      cellX += cellWidth.toFloat + gapHorizontal
      if column == grid.columns - 1:
        cellY += cellHeight.toFloat + gapVertical
