import algorithm, bumpy, chroma, flatty/binny, flatty/encode, math, ../common, ../paths,
    strutils, tables, unicode, vmath

## See https://docs.microsoft.com/en-us/typography/opentype/spec/

export tables

type
  EncodingRecord* = object
    platformID*: uint16
    encodingID*: uint16
    offset*: uint32

  CmapTable* = ref object
    version*: uint16
    numTables*: uint16
    encodingRecords*: seq[EncodingRecord]
    # The code points the font maps, ascending, and the glyph of each: a
    # binary search, where two hash tables (one each way, the reverse one
    # never read) were most of the table's memory (`glyphIdOf`).
    runes: seq[int32]
    glyphIds: seq[uint16]

  HeadTable* = ref object
    majorVersion*: uint16
    minorVersion*: uint16
    fontRevision*: float32
    checkSumAdjustment*: uint32
    magicNumber*: uint32
    flags*: uint16
    unitsPerEm*: uint16
    created*: float64
    modified*: float64
    xMin*: int16
    yMin*: int16
    xMax*: int16
    yMax*: int16
    macStyle*: uint16
    lowestRecPPEM*: uint16
    fontDirectionHint*: int16
    indexToLocFormat*: int16
    glyphDataFormat*: int16

  HheaTable* = ref object
    majorVersion*: uint16
    minorVersion*: uint16
    ascender*: int16
    descender*: int16
    lineGap*: int16
    advanceWidthMax*: uint16
    minLeftSideBearing*: int16
    minRightSideBearing*: int16
    xMaxExtent*: int16
    caretSlopeRise*: int16
    caretSlopeRun*: int16
    caretOffset*: int16
    metricDataFormat*: int16
    numberOfHMetrics*: uint16

  MaxpTable* = ref object
    version*: float32
    numGlyphs*: uint16
    maxPoints*: uint16
    maxContours*: uint16
    maxCompositePoints*: uint16
    maxCompositeContours*: uint16
    maxZones*: uint16
    maxTwilightPoints*: uint16
    maxStorage*: uint16
    maxFunctionDefs*: uint16
    maxInstructionDefs*: uint16
    maxStackElements*: uint16
    maxSizeOfInstructions*: uint16
    maxComponentElements*: uint16
    maxComponentDepth*: uint16

  LongHorMetricRecord* = object
    advanceWidth*: uint16
    leftSideBearing*: int16

  HmtxTable* = ref object
    hMetrics*: seq[LongHorMetricRecord]
    leftSideBearings*: seq[int16]

  NameRecord* = object
    platformID*: uint16
    encodingID*: uint16
    languageID*: uint16
    nameID*: uint16
    length*: uint16
    offset*: uint16
    text*: string

  NameTable* = ref object
    format*: uint16
    count*: uint16
    stringOffset*: uint16
    nameRecords*: seq[NameRecord]

  OS2Table* = ref object
    version*: uint16
    xAvgCharWidth*: int16
    usWeightClass*: uint16
    usWidthClass*: uint16
    fsType*: uint16
    ySubscriptXSize*: int16
    ySubscriptYSize*: int16
    ySubscriptXOffset*: int16
    ySubscriptYOffset*: int16
    ySuperscriptXSize*: int16
    ySuperscriptYSize*: int16
    ySuperscriptXOffset*: int16
    ySuperscriptYOffset*: int16
    yStrikeoutSize*: int16
    yStrikeoutPosition*: int16
    sFamilyClass*: int16
    panose*: array[10, uint8]
    ulUnicodeRange1*: uint32
    ulUnicodeRange2*: uint32
    ulUnicodeRange3*: uint32
    ulUnicodeRange4*: uint32
    achVendID*: string
    fsSelection*: uint16
    usFirstCharIndex*: uint16
    usLastCharIndex*: uint16
    sTypoAscender*: int16
    sTypoDescender*: int16
    sTypoLineGap*: int16
    usWinAscent*: uint16
    usWinDescent*: uint16
    ulCodePageRange1*: uint32
    ulCodePageRange2*: uint32
    sxHeight*: int16
    sCapHeight*: int16
    usDefaultChar*: uint16
    usBreakChar*: uint16
    usMaxContext*: uint16
    usLowerOpticalPointSize*: uint16
    usUpperOpticalPointSize*: uint16

  LocaTable* = ref object
    offsets*: seq[uint32]

  GlyfTable* = ref object
    offsets*: seq[uint32]

  KernPair* = object
    left*: uint16
    right*: uint16
    value*: int16

  KernSubTable* = object
    version*: uint16
    length*: uint16
    coverage*: uint16
    nPairs*: uint16
    searchRange*: uint16
    entrySelector*: uint16
    rangeShift*: uint16
    kernPairs*: seq[KernPair]

  KernTable* = ref object
    version*: uint16
    nTables*: uint16
    subTables*: seq[KernSubTable]
    kerningPairs: Table[(uint16, uint16), float32]

  TableRecord* = object
    tag*: string
    checksum*: uint32
    offset*: uint32
    length*: uint32

  # LangSys = object
  #   lookupOrderOffset: uint16
  #   requiredFeatureIndex: uint16
  #   featureIndexCount: uint16
  #   featureIndices: seq[uint16]

  # LangSysRecord = object
  #   langSysTag: string
  #   langSysOffset: uint16
  #   langSys: LangSys

  # Script = object
  #   defaultLangSysOffset: uint16
  #   langSysCount: uint16
  #   langSysRecords: seq[LangSysRecord]

  # ScriptRecord = object
  #   scriptTag: string
  #   scriptOffset: uint16
  #   script: Script

  # ScriptList = object
  #   scriptCount: uint16
  #   scriptRecords: seq[ScriptRecord]

  # Feature = object
  #   featureParamsOffset: uint16
  #   lookupIndexCount: uint16
  #   lookupListIndices: seq[uint16]

  # FeatureRecord = object
  #   featureTag: string
  #   featureOffset: uint16
  #   feature: Feature

  # FeatureList = object
  #   featureCount: uint16
  #   featureRecords: seq[FeatureRecord]

  RangeRecord = object
    startGlyphID: uint16
    endGlyphID: uint16
    startCoverageIndex: uint16

  Coverage = object
    coverageFormat: uint16
    glyphCount: uint16
    glyphArray: seq[uint16]
    rangeCount: uint16
    rangeRecords: seq[RangeRecord]

  ValueRecord = object
    xPlacement: int16
    yPlacement: int16
    xAdvance: int16
    yAdvance: int16
    xPlaDeviceOffset: uint16
    yPlaDeviceOffset: uint16
    xAdvDeviceOffset: uint16
    yAdvDeviceOffset: uint16

  PairValueRecord = object
    secondGlyph: uint16
    valueRecord1: ValueRecord
    valueRecord2: ValueRecord

  PairSet = object
    pairValueCount: uint16
    pairValueRecords: seq[PairValueRecord]

  Class2Record = object
    valueRecord1: ValueRecord
    valueRecord2: ValueRecord

  Class1Record = object
    class2Records: seq[Class2Record]

  ClassRangeRecord = object
    startGlyphID: uint16
    endGlyphID: uint16
    class: uint16

  ClassDef = object
    classFormat: uint16
    startGlyphID: uint16
    glyphCount: uint16
    classValueArray: seq[uint16]
    classRangeCount: uint16
    classRangeRecords: seq[ClassRangeRecord]

  PairPos = ref object
    posFormat: uint16
    coverageOffset: uint16
    valueFormat1: uint16
    valueFormat2: uint16
    pairSetCount: uint16
    pairSetOffsets: seq[uint16]
    pairSets: seq[PairSet]
    classDef1Offset: uint16
    classDef2Offset: uint16
    class1Count: uint16
    class2Count: uint16
    class1Records: seq[Class1Record]
    classDef1: ClassDef
    classDef2: ClassDef
    coverage: Coverage
    # The horizontal adjustments, by pair: (first glyph, second glyph) for
    # format 1, (first class, second class) for format 2, as
    # `first shl 16 or second`, ascending, and each one's xAdvance. Sorted
    # arrays and the font's own coverage and class definitions take a
    # tenth of the hash tables they replace (Ubuntu-Regular's eight pair
    # tables: ~350 KB on a 32-bit microcontroller).
    pairKeys: seq[uint32]
    pairValues: seq[int16]

  Lookup = object
    lookupType: uint16
    lookupFlag: uint16
    subTableCount: uint16
    subTableOffsets: seq[uint16]
    markFilteringSet: uint16

  LookupList = object
    lookupCount: uint16
    lookupOffsets: seq[uint16]
    lookups: seq[Lookup]
    pairPosTables: seq[PairPos]

  GposTable = ref object
    majorVersion: uint16
    minorVersion: uint16
    scriptListOffset: uint16
    featureListOffset: uint16
    lookupListOffset: uint16
    featureVariationsOffset: uint32
    # scriptList: ScriptList
    # featureList: FeatureList
    lookupList: LookupList

  PostTable = ref object
    version*: float32
    italicAngle*: float32
    underlinePosition*: int16
    underlineThickness*: int16
    isFixedPitch*: uint32

  CFFHeader = ref object
    formatMajor: uint8
    formatMinor: uint8
    size: uint8
    offsetSize: uint8

  CFFTopDict = ref object
    charStrings: int
    charset: int
    charstringType: int
    cidCount: int
    cidFontRevision: int
    cidFontType: int
    cidFontVersion: int
    copyright: string
    encoding: int
    familyName: string

    fdArray: int
    fdSelect: int
    fdArraySeq: seq[CFFTopDict]
    fdSelectSeq: seq[int]

    fontBBox: array[4, float32]
    fontMatrix: array[6, float32]
    fontName: string
    fullName: string
    isFixedPitch: int
    italicAngle: int
    notice: string
    paintType: int
    private: array[2, float32]
    subrs: int
    subrsBias: int
    subrIndex: seq[string]
    defaultWidthX: int
    nominalWidthX: int
    ros: array[3, string]
    strokeWidth: int
    uidBase: int
    underlinePosition: int
    underlineThickness: int
    uniqueId: int
    version: string
    weight: string

  CFFTable = ref object
    ## Contains the glyph outlines in PostScript format.
    header: CFFHeader
    nameIndex: seq[string]
    topDictIndex: seq[string]
    stringIndex: seq[string]
    globalSubrIndex: seq[string]
    topDict: CFFTopDict
    charIndex: seq[(int, int)]
    isCID: bool

  ColrLayer* = object
    glyphId*: uint16
    paletteIndex*: uint16

  ColrTable* = ref object
    ## Layered color glyphs (COLR version 0 records).
    version*: uint16
    baseGlyphs*: Table[uint16, seq[ColrLayer]]

  CpalTable* = ref object
    ## Color palettes used by the COLR table.
    numPaletteEntries*: uint16
    palettes*: seq[seq[ColorRGBA]]

  BitmapGlyphRecord = object
    imageFormat: uint16
    dataOffset: int ## Absolute offset of the glyph data block in the buffer.
    dataLen: int
    hasBigMetrics: bool
    width, height: int
    bearingX, bearingY: int

  BitmapStrike = object
    ppem: int
    glyphs: Table[uint16, BitmapGlyphRecord]

  CblcTable* = ref object
    ## Color bitmap (PNG) glyph index, data lives in the CBDT table.
    strikes: seq[BitmapStrike]

  SbixStrike = object
    ppem: int
    offset: int ## Absolute offset of the strike in the buffer.
    glyphDataOffsets: seq[uint32]

  SbixTable* = ref object
    ## Apple-style color bitmap (PNG) glyphs.
    strikes: seq[SbixStrike]

  ColorGlyphLayer* = object
    ## A single layer of a COLR color glyph.
    path*: Path        ## Layer outline in font units, y-flipped like getGlyphPath.
    color*: ColorRGBA
    useTextColor*: bool ## Layer uses the text fill color instead of a palette color.

  BitmapGlyph* = object
    ## An embedded color bitmap glyph (CBDT or sbix).
    png*: string       ## Raw PNG file data.
    ppem*: float32     ## Pixels per em of the bitmap strike.
    xOffset*: float32  ## Origin to bitmap left edge, in strike pixels.
    yOffset*: float32  ## Baseline to bitmap top edge (positive up), in strike
                       ## pixels. If yOffsetIsBottom, baseline to bottom edge.
    yOffsetIsBottom*: bool

  OpenType* = ref object
    buf*: string
      ## The font's bytes from `bufBase` on: only the glyf table for a font
      ## whose outlines are its one later reader (`parseOpenType`).
    bufBase: int
    version*: uint32
    numTables*: uint16
    searchRange*: uint16
    entrySelector*: uint16
    rangeShift*: uint16
    tableRecords*: Table[string, TableRecord]
    cmap*: CmapTable
    head*: HeadTable
    hhea*: HheaTable
    maxp*: MaxpTable
    hmtx*: HmtxTable
    name*: NameTable
    os2*: OS2Table
    loca*: LocaTable
    glyf*: GlyfTable
    kern*: KernTable
    gpos*: GposTable
    post*: PostTable
    cff*: CFFTable
    colr*: ColrTable
    cpal*: CpalTable
    cblc*: CblcTable
    sbix*: SbixTable
    colorGlyphLayers: Table[Rune, seq[ColorGlyphLayer]]

when defined(release):
  {.push checks: off.}

const
  maxCompositeGlyphRecursion* = 8
    ## Composites inside composites. Each level is stack, and a board draws
    ## text with a few KB of it left; the fonts we ship and offer go 4 deep.
  maxCompositeGlyphComponents = 256
    ## The components one glyph is made of, those of its components included:
    ## levels that each name the next one a few times over are a glyph that
    ## never ends. 21 is the most in those fonts.

template eofCheck(buf: string, readTo: int) =
  if readTo > buf.len:
    failPixie("Unexpected error reading font data, EOF")

template failUnsupported(msg: string) =
  failPixie("Unsupported font " & msg)

proc readUint16Seq(buf: string, offset, len: int): seq[uint16] =
  result = newSeq[uint16](len)
  for i in 0 ..< len:
    result[i] = buf.readUint16(offset + i * 2).swap()

proc readFixed32(buf: string, offset: int): float32 =
  ## Packed 32-bit value with major and minor version numbers.
  ceil(buf.readInt32(offset).swap().float32 / 65536.0 * 100000.0) / 100000.0

proc readFixed16(buf: string, offset: int): float32 =
  ## Reads 16-bit signed fixed number with the low 14 bits of fraction (2.14).
  buf.readInt16(offset).swap().float32 / 16384.0

proc readLongDateTime(buf: string, offset: int): float64 =
  ## Date and time represented in number of seconds since 12:00 midnight,
  ## January 1, 1904, UTC.
  buf.readInt64(offset).swap().float64 - 2082844800

proc readVersion16Dot16(buf: string, offset: int): float32 =
  ## Version16Dot16 is a packed value: the upper 16 bits comprise a major
  ## version number, and the lower 16 bits, a minor version
  let
    data = buf.readUint32(offset + 0).swap()
    majorDigit = (data and 0x000F0000) shr 16
    minorDigit = (data and 0x0000F000) shr 12
  if majorDigit > 9 or minorDigit > 9:
    failUnsupported("invalid version format")
  majorDigit.float32 + minorDigit.float32 / 10

proc parseCmapTable(buf: string, offset: int): CmapTable =
  var i = offset
  buf.eofCheck(i + 4)

  result = CmapTable()
  result.version = buf.readUint16(i + 0).swap()
  result.numTables = buf.readUint16(i + 2).swap()
  i += 4

  for j in 0 ..< result.numTables.int:
    buf.eofCheck(i + 8)

    var encodingRecord: EncodingRecord
    encodingRecord.platformID = buf.readUint16(i + 0).swap()
    encodingRecord.encodingID = buf.readUint16(i + 2).swap()
    encodingRecord.offset = buf.readUint32(i + 4).swap()
    i += 8

    if encodingRecord.platformID == 3 or encodingRecord.platformID == 0:
      # Windows and Unicode platforms, the subtable formats are the same.
      var i = offset + encodingRecord.offset.int
      buf.eofCheck(i + 2)

      let format = buf.readUint16(i + 0).swap()
      if format == 4:
        # https://learn.microsoft.com/en-us/typography/opentype/spec/cmap#format-4-segment-mapping-to-delta-values
        type Format4 = object
          format: uint16
          length: uint16
          language: uint16
          segCountX2: uint16
          searchRange: uint16
          entrySelector: uint16
          rangeShift: uint16
          endCodes: seq[uint16]
          reservedPad: uint16
          startCodes: seq[uint16]
          idDeltas: seq[uint16]
          idRangeOffsets: seq[uint16]

        buf.eofCheck(i + 14)

        var subTable: Format4
        subTable.format = format
        subTable.length = buf.readUint16(i + 2).swap()
        subTable.language = buf.readUint16(i + 4).swap()
        subTable.segCountX2 = buf.readUint16(i + 6).swap()
        let segCount = (subtable.segCountX2 div 2).int
        subTable.searchRange = buf.readUint16(i + 8).swap()
        subTable.entrySelector = buf.readUint16(i + 10).swap()
        subTable.rangeShift = buf.readUint16(i + 12).swap()
        i += 14

        buf.eofCheck(i + 2 + 4 * segCount * 2)

        subTable.endCodes = buf.readUint16Seq(i, segCount)
        i += segCount * 2
        subTable.reservedPad = buf.readUint16(i + 0).swap()
        i += 2
        subTable.startCodes = buf.readUint16Seq(i, segCount)
        i += segCount * 2
        subTable.idDeltas = buf.readUint16Seq(i, segCount)
        i += segCount * 2
        let idRangeOffsetPos = i
        subTable.idRangeOffsets = buf.readUint16Seq(i, segCount)
        i += segCount * 2

        for k in 0 ..< segCount:
          let
            endCode = subTable.endCodes[k]
            startCode = subTable.startCodes[k]
            idDelta = subTable.idDeltas[k].int
            idRangeOffset = subTable.idRangeOffsets[k].int
          for c in startCode .. endCode:
            var glyphId: int
            if idRangeOffset != 0:
              var glyphIdOffset = idRangeOffsetPos + k * 2
              glyphIdOffset += idRangeOffset
              glyphIdOffset += (c - startCode).int * 2
              buf.eofCheck(glyphIdOffset + 2)
              glyphId = buf.readUint16(glyphIdOffset).swap().int
              if glyphId != 0:
                glyphId = (glyphId + idDelta) and 0xFFFF
            else:
              glyphId = (c.int + idDelta) and 0xFFFF

            if c != 65535:
              result.runes.add c.int32
              result.glyphIds.add glyphId.uint16

      elif format == 12:
        # https://learn.microsoft.com/en-us/typography/opentype/spec/cmap#format-12-segmented-coverage
        type Format12 = object
          format: uint16
          reserved: uint16
          length: uint32
          language: uint32
          numGroups: uint32

        buf.eofCheck(i + 16)

        var subTable: Format12
        subTable.format = format
        subTable.reserved = buf.readUint16(i + 2).swap()
        subTable.length = buf.readUint32(i + 4).swap()
        subTable.language = buf.readUint32(i + 8).swap()
        subTable.numGroups = buf.readUint32(i + 12).swap()
        i += 16

        buf.eofCheck(i + subTable.numGroups.int * 12)

        for k in 0 ..< subTable.numGroups:
          let startCharCode = buf.readUint32(i + 0).swap()
          let endCharCode = buf.readUint32(i + 4).swap()
          let startGlyphId = buf.readUint32(i + 8).swap()

          for c in startCharCode .. endCharCode:
            let glyphId = startGlyphId + (c - startCharCode)
            if glyphId > uint16.high:
              # TODO: currently only 16 bit glyph ids are supported
              failPixie("Found glyph outside of uint16 range: " & $glyphId)

            result.runes.add c.int32
            result.glyphIds.add uint16(glyphId)

          i += 12

      else:
        # TODO implement other windows formats
        discard
    else:
      # TODO implement other cmap platformIDs
      discard
  # Sorted by code point; for one mapped twice (two subtables) the last
  # mapping read wins, as it did in a table.
  let mapped = result.runes
  var order = newSeq[int](mapped.len)
  for k in 0 ..< order.len: order[k] = k
  order.sort(proc(a, b: int): int =
    result = cmp(mapped[a], mapped[b])
    if result == 0: result = cmp(a, b))
  var
    runes = newSeqOfCap[int32](order.len)
    glyphIds = newSeqOfCap[uint16](order.len)
  for k, at in order:
    if k + 1 < order.len and mapped[order[k + 1]] == mapped[at]:
      continue
    runes.add mapped[at]
    glyphIds.add result.glyphIds[at]
  result.runes = runes
  result.glyphIds = glyphIds

proc parseHeadTable(buf: string, offset: int): HeadTable =
  buf.eofCheck(offset + 54)

  result = HeadTable()
  result.majorVersion = buf.readUint16(offset + 0).swap()
  if result.majorVersion != 1:
    failUnsupported("Head major version")
  result.minorVersion = buf.readUint16(offset + 2).swap()
  if result.minorVersion != 0:
    failUnsupported("Head minor version")
  result.fontRevision = buf.readFixed32(offset + 4)
  result.checkSumAdjustment = buf.readUint32(offset + 8).swap()
  result.magicNumber = buf.readUint32(offset + 12).swap()
  result.flags = buf.readUint16(offset + 16).swap()
  result.unitsPerEm = buf.readUint16(offset + 18).swap()
  result.created = buf.readLongDateTime(offset + 20)
  result.modified = buf.readLongDateTime(offset + 28)
  result.xMin = buf.readInt16(offset + 36).swap()
  result.yMin = buf.readInt16(offset + 38).swap()
  result.xMax = buf.readInt16(offset + 40).swap()
  result.yMax = buf.readInt16(offset + 42).swap()
  result.macStyle = buf.readUint16(offset + 44).swap()
  result.lowestRecPPEM = buf.readUint16(offset + 46).swap()
  result.fontDirectionHint = buf.readInt16(offset + 48).swap()
  result.indexToLocFormat = buf.readInt16(offset + 50).swap()
  result.glyphDataFormat = buf.readInt16(offset + 52).swap()
  if result.glyphDataFormat != 0:
    failUnsupported("Head glyph data format")

proc parseHheaTable(buf: string, offset: int): HheaTable =
  buf.eofCheck(offset + 36)

  result = HheaTable()
  result.majorVersion = buf.readUint16(offset + 0).swap()
  if result.majorVersion != 1:
    failUnsupported("Hhea major version")
  result.minorVersion = buf.readUint16(offset + 2).swap()
  if result.minorVersion != 0:
    failUnsupported("Hhea minor version")
  result.ascender = buf.readInt16(offset + 4).swap()
  result.descender = buf.readInt16(offset + 6).swap()
  result.lineGap = buf.readInt16(offset + 8).swap()
  result.advanceWidthMax = buf.readUint16(offset + 10).swap()
  result.minLeftSideBearing = buf.readInt16(offset + 12).swap()
  result.minRightSideBearing = buf.readInt16(offset + 14).swap()
  result.xMaxExtent = buf.readInt16(offset + 16).swap()
  result.caretSlopeRise = buf.readInt16(offset + 18).swap()
  result.caretSlopeRun = buf.readInt16(offset + 20).swap()
  result.caretOffset = buf.readInt16(offset + 22).swap()
  # discard buf.readUint16(offset + 24).swap() # Reserved
  # discard buf.readUint16(offset + 26).swap() # Reserved
  # discard buf.readUint16(offset + 28).swap() # Reserved
  # discard buf.readUint16(offset + 30).swap() # Reserved
  result.metricDataFormat = buf.readInt16(offset + 32).swap()
  if result.metricDataFormat != 0:
    failUnsupported("Hhea metric data format")
  result.numberOfHMetrics = buf.readUint16(offset + 34).swap()

proc parseMaxpTable(buf: string, offset: int): MaxpTable =
  buf.eofCheck(offset + 32)

  result = MaxpTable()
  result.version = buf.readVersion16Dot16(offset + 0)
  case result.version
  of 0.5:
    result.numGlyphs = buf.readUint16(offset + 4).swap()
  of 1.0:
    result.numGlyphs = buf.readUint16(offset + 4).swap()
    result.maxPoints = buf.readUint16(offset + 6).swap()
    result.maxContours = buf.readUint16(offset + 8).swap()
    result.maxCompositePoints = buf.readUint16(offset + 10).swap()
    result.maxCompositeContours = buf.readUint16(offset + 12).swap()
    result.maxZones = buf.readUint16(offset + 14).swap()
    result.maxTwilightPoints = buf.readUint16(offset + 16).swap()
    result.maxStorage = buf.readUint16(offset + 18).swap()
    result.maxFunctionDefs = buf.readUint16(offset + 20).swap()
    result.maxInstructionDefs = buf.readUint16(offset + 22).swap()
    result.maxStackElements = buf.readUint16(offset + 24).swap()
    result.maxSizeOfInstructions = buf.readUint16(offset + 26).swap()
    result.maxComponentElements = buf.readUint16(offset + 28).swap()
    result.maxComponentDepth = buf.readUint16(offset + 30).swap()
  else:
    failUnsupported("Maxp version")

proc parseHmtxTable(
  buf: string, offset: int, hhea: HheaTable, maxp: MaxpTable
): HmtxTable =
  var i = offset

  let
    hMetricsSize = hhea.numberOfHMetrics.int * 4
    leftSideBearingsSize = (maxp.numGlyphs - hhea.numberOfHMetrics).int * 2

  buf.eofCheck(i + hMetricsSize + leftSideBearingsSize)

  result = HmtxTable()
  for glyph in 0 ..< maxp.numGlyphs.int:
    if glyph < hhea.numberOfHMetrics.int:
      var record = LongHorMetricRecord()
      record.advanceWidth = buf.readUint16(i + 0).swap()
      record.leftSideBearing = buf.readInt16(i + 2).swap()
      result.hMetrics.add(record)
      i += 4
    else:
      result.leftSideBearings.add(buf.readInt16(i).swap())
      i += 2

proc parseNameTable(buf: string, offset: int): NameTable =
  var i = offset

  buf.eofCheck(i + 6)

  result = NameTable()
  result.format = buf.readUint16(i + 0).swap()
  if result.format != 0:
    failUnsupported("Name format")
  result.count = buf.readUint16(i + 2).swap()
  result.stringOffset = buf.readUint16(i + 4).swap()

  i += 6

  buf.eofCheck(i + result.count.int * 12)

  for j in 0 ..< result.count.int:
    var record: NameRecord
    record.platformID = buf.readUint16(i + 0).swap()
    record.encodingID = buf.readUint16(i + 2).swap()
    record.languageID = buf.readUint16(i + 4).swap()
    record.nameID = buf.readUint16(i + 6).swap()
    record.length = buf.readUint16(i + 8).swap()
    record.offset = buf.readUint16(i + 10).swap()
    let textAt = offset + result.stringOffset.int + record.offset.int
    buf.eofCheck(textAt + record.length.int)
    record.text = buf[textAt ..< textAt + record.length.int]
    if record.platformID == 3 and
      record.encodingID == 1 and
      record.languageID == 1033:
      record.text = fromUTF16BE(record.text)

    record.text = record.text
    result.nameRecords.add(record)
    i += 12

proc parseOS2Table(buf: string, offset: int): OS2Table =
  var i = offset

  buf.eofCheck(i + 78)

  result = OS2Table()
  result.version = buf.readUint16(i + 0).swap()
  result.xAvgCharWidth = buf.readInt16(i + 2).swap()
  result.usWeightClass = buf.readUint16(i + 4).swap()
  result.usWidthClass = buf.readUint16(i + 6).swap()
  result.fsType = buf.readUint16(i + 8).swap()
  result.ySubscriptXSize = buf.readInt16(i + 10).swap()
  result.ySubscriptYSize = buf.readInt16(i + 12).swap()
  result.ySubscriptXOffset = buf.readInt16(i + 14).swap()
  result.ySubscriptYOffset = buf.readInt16(i + 16).swap()
  result.ySuperscriptXSize = buf.readInt16(i + 18).swap()
  result.ySuperscriptYSize = buf.readInt16(i + 20).swap()
  result.ySuperscriptXOffset = buf.readInt16(i + 22).swap()
  result.ySuperscriptYOffset = buf.readInt16(i + 24).swap()
  result.yStrikeoutSize = buf.readInt16(i + 26).swap()
  result.yStrikeoutPosition = buf.readInt16(i + 28).swap()
  result.sFamilyClass = buf.readInt16(i + 30).swap()
  i += 32
  for i in 0 ..< 10:
    result.panose[i] = buf.readUint8(i + i)
  i += 10
  result.ulUnicodeRange1 = buf.readUint32(i + 0).swap()
  result.ulUnicodeRange2 = buf.readUint32(i + 4).swap()
  result.ulUnicodeRange3 = buf.readUint32(i + 8).swap()
  result.ulUnicodeRange4 = buf.readUint32(i + 12).swap()
  result.achVendID = buf.readStr(i + 16, 4)
  result.fsSelection = buf.readUint16(i + 20).swap()
  result.usFirstCharIndex = buf.readUint16(i + 22).swap()
  result.usLastCharIndex = buf.readUint16(i + 24).swap()
  result.sTypoAscender = buf.readInt16(i + 26).swap()
  result.sTypoDescender = buf.readInt16(i + 28).swap()
  result.sTypoLineGap = buf.readInt16(i + 30).swap()
  result.usWinAscent = buf.readUint16(i + 32).swap()
  result.usWinDescent = buf.readUint16(i + 34).swap()
  i += 36

  if result.version >= 1.uint16:
    buf.eofCheck(i + 8)
    result.ulCodePageRange1 = buf.readUint32(i + 0).swap()
    result.ulCodePageRange2 = buf.readUint32(i + 4).swap()
    i += 8

  if result.version >= 2.uint16:
    buf.eofCheck(i + 10)
    result.sxHeight = buf.readInt16(i + 0).swap()
    result.sCapHeight = buf.readInt16(i + 2).swap()
    result.usDefaultChar = buf.readUint16(i + 4).swap()
    result.usBreakChar = buf.readUint16(i + 6).swap()
    result.usMaxContext = buf.readUint16(i + 8).swap()
    i += 10

  if result.version >= 5.uint16:
    buf.eofCheck(i + 4)
    result.usLowerOpticalPointSize = buf.readUint16(i + 0).swap()
    result.usUpperOpticalPointSize = buf.readUint16(i + 2).swap()
    i += 4

proc parseLocaTable(
  buf: string, offset: int, head: HeadTable, maxp: MaxpTable
): LocaTable =
  var i = offset

  result = LocaTable()
  if head.indexToLocFormat == 0:
    # uint16
    buf.eofCheck(i + maxp.numGlyphs.int * 2)
    for _ in 0 ..< maxp.numGlyphs.int:
      result.offsets.add(buf.readUint16(i).swap().uint32 * 2)
      i += 2
  else:
    # uint32
    buf.eofCheck(i + maxp.numGlyphs.int * 4)
    for _ in 0 ..< maxp.numGlyphs.int:
      result.offsets.add(buf.readUint32(i).swap())
      i += 4

proc parseGlyfTable(
  buf: string, offset: int, loca: LocaTable
): GlyfTable =
  ## Takes over loca's offsets, made absolute, rather than keeping a copy.
  result = GlyfTable()
  result.offsets = move(loca.offsets)
  for glyphId in 0 ..< result.offsets.len:
    result.offsets[glyphId] += offset.uint32

proc parseKernTable(buf: string, offset: int): KernTable =
  var i = offset

  buf.eofCheck(i + 2)

  let version = buf.readUint16(i + 0).swap()
  i += 2

  if version == 0:
    buf.eofCheck(i + 2)

    result = KernTable()
    result.version = version
    result.nTables = buf.readUint16(i + 0).swap()
    i += 2

    for _ in 0 ..< result.nTables.int:
      buf.eofCheck(i + 14)

      var subTable: KernSubTable
      subtable.version = buf.readUint16(i + 0).swap()
      if subTable.version != 0:
        failUnsupported("Kern subtable version")
      subTable.length = buf.readUint16(i + 2).swap()
      subTable.coverage = buf.readUint16(i + 4).swap()
      if subTable.coverage shr 8 != 0:
        failUnsupported("Kern subtable coverage")
      subTable.nPairs = buf.readUint16(i + 6).swap()
      subTable.searchRange = buf.readUint16(i + 8).swap()
      subTable.entrySelector = buf.readUint16(i + 10).swap()
      subTable.rangeShift = buf.readUint16(i + 12).swap()
      i += 14

      for _ in 0 ..< subTable.nPairs.int:
        buf.eofCheck(i + 6)

        var pair: KernPair
        pair.left = buf.readUint16(i + 0).swap()
        pair.right = buf.readUint16(i + 2).swap()
        pair.value = buf.readInt16(i + 4).swap()
        subTable.kernPairs.add(pair)
        i += 6

      result.subTables.add(subTable)

      for table in result.subTables:
        if (table.coverage and 1) != 0: # Horizontal data
          for pair in table.kernPairs:
            if pair.value != 0:
              let key = (pair.left, pair.right)
              var value = pair.value.float32
              if (table.coverage and 0b1000) != 0: # Override
                discard
              else: # Accumulate
                value += result.kerningPairs.getOrDefault(key, 0)
              result.kerningPairs[key] = value

  elif version == 1:
    discard # Mac format
  else:
    failUnsupported("Kern version")

proc parseCFFIndexOffsets(
  buf: string, start: var int, stripZero = false
): seq[(int, int)] =
  ## A CFF INDEX at `start`: where each of its objects is in `buf`, every one
  ## inside it (the reader runs with the checks off in a release, and every
  ## place it reads comes from the font). `start` moves past the INDEX.

  proc getOffset(buf: string, offset, offSize: int): int =
    var v = 0
    for i in 0 ..< offSize:
      v = v shl 8
      v += buf.readUint8(offset + i).int
    return v

  # Compute all of the offsets first.
  var offsets: seq[int]
  buf.eofCheck(start + 2)
  let count = buf.readUint16(start).swap().int
  var endOffset = 0
  var objectOffset = 0
  if count != 0:
    buf.eofCheck(start + 3)
    var offsetSize = buf.readUint8(start + 2).int
    if offsetSize < 1 or offsetSize > 4:
      failPixie("Invalid CFF INDEX offset size")
    buf.eofCheck(start + 3 + (count + 1) * offsetSize)
    objectOffset = start + ((count.int + 1) * offsetSize.int) + 2
    var pos = start + 3
    for i in 0 .. count.int:
      let offset = buf.getOffset(pos, offsetSize.int)
      # Offsets count from 1 and never go back.
      if offset < 1 or (i > 0 and offset < offsets[^1]):
        failPixie("Invalid CFF INDEX offsets")
      offsets.add(offset)

      pos += offsetSize
    endOffset = objectOffset + offsets[count]
    buf.eofCheck(endOffset)
  else:
    endOffset = start + 2

  # Using the offsets get the objects, which are:
  # * binary strings
  # * null terminate ascii strings
  for i in 0 ..< offsets.len - 1:
    var
      a = objectOffset + offsets[i]
      b = objectOffset + offsets[i + 1]
    if stripZero and b > a:
      dec b # ignore 0 at the end
    result.add((a, b))
  start = endOffset

proc parseCFFIndex(buf: string, start: var int, stripZero = false): seq[string] =
  let offsets = parseCFFIndexOffsets(buf, start, stripZero)
  for (a, b) in offsets:
    result.add(buf[a ..< b])

const cffStandardStrings = [
  ".notdef", "space", "exclam", "quotedbl", "numbersign", "dollar", "percent",
  "ampersand", "quoteright", "parenleft", "parenright", "asterisk", "plus",
  "comma", "hyphen", "period", "slash", "zero", "one", "two", "three", "four",
  "five", "six", "seven", "eight", "nine", "colon", "semicolon", "less",
  "equal", "greater", "question", "at", "A", "B", "C", "D", "E", "F", "G", "H",
  "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W",
  "X", "Y", "Z", "bracketleft", "backslash", "bracketright", "asciicircum",
  "underscore", "quoteleft", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j",
  "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y",
  "z", "braceleft", "bar", "braceright", "asciitilde", "exclamdown", "cent",
  "sterling", "fraction", "yen", "florin", "section", "currency", "quotesingle",
  "quotedblleft", "guillemotleft", "guilsinglleft", "guilsinglright", "fi",
  "fl", "endash", "dagger", "daggerdbl", "periodcentered", "paragraph",
  "bullet", "quotesinglbase", "quotedblbase", "quotedblright", "guillemotright",
  "ellipsis", "perthousand", "questiondown", "grave", "acute", "circumflex",
  "tilde", "macron", "breve", "dotaccent", "dieresis", "ring", "cedilla",
  "hungarumlaut", "ogonek", "caron", "emdash", "AE", "ordfeminine", "Lslash",
  "Oslash", "OE", "ordmasculine", "ae", "dotlessi", "lslash", "oslash", "oe",
  "germandbls", "onesuperior", "logicalnot", "mu", "trademark", "Eth",
  "onehalf", "plusminus", "Thorn", "onequarter", "divide", "brokenbar",
  "degree", "thorn", "threequarters", "twosuperior", "registered", "minus",
  "eth", "multiply", "threesuperior", "copyright", "Aacute", "Acircumflex",
  "Adieresis", "Agrave", "Aring", "Atilde", "Ccedilla", "Eacute", "Ecircumflex",
  "Edieresis", "Egrave", "Iacute", "Icircumflex", "Idieresis", "Igrave",
  "Ntilde", "Oacute", "Ocircumflex", "Odieresis", "Ograve", "Otilde", "Scaron",
  "Uacute", "Ucircumflex", "Udieresis", "Ugrave", "Yacute", "Ydieresis",
  "Zcaron", "aacute", "acircumflex", "adieresis", "agrave", "aring", "atilde",
  "ccedilla", "eacute", "ecircumflex", "edieresis", "egrave", "iacute",
  "icircumflex", "idieresis", "igrave", "ntilde", "oacute", "ocircumflex",
  "odieresis", "ograve", "otilde", "scaron", "uacute", "ucircumflex",
  "udieresis", "ugrave", "yacute", "ydieresis", "zcaron", "exclamsmall",
  "Hungarumlautsmall", "dollaroldstyle", "dollarsuperior", "ampersandsmall",
  "Acutesmall", "parenleftsuperior", "parenrightsuperior", "266 ff",
  "onedotenleader", "zerooldstyle", "oneoldstyle", "twooldstyle",
  "threeoldstyle", "fouroldstyle", "fiveoldstyle", "sixoldstyle",
  "sevenoldstyle", "eightoldstyle", "nineoldstyle", "commasuperior",
  "threequartersemdash", "periodsuperior", "questionsmall", "asuperior",
  "bsuperior", "centsuperior", "dsuperior", "esuperior", "isuperior",
  "lsuperior", "msuperior", "nsuperior", "osuperior", "rsuperior", "ssuperior",
  "tsuperior", "ff", "ffi", "ffl", "parenleftinferior", "parenrightinferior",
  "Circumflexsmall", "hyphensuperior", "Gravesmall", "Asmall", "Bsmall",
  "Csmall", "Dsmall", "Esmall", "Fsmall", "Gsmall", "Hsmall", "Ismall",
  "Jsmall", "Ksmall", "Lsmall", "Msmall", "Nsmall", "Osmall", "Psmall",
  "Qsmall", "Rsmall", "Ssmall", "Tsmall", "Usmall", "Vsmall", "Wsmall",
  "Xsmall", "Ysmall", "Zsmall", "colonmonetary", "onefitted", "rupiah",
  "Tildesmall", "exclamdownsmall", "centoldstyle", "Lslashsmall", "Scaronsmall",
  "Zcaronsmall", "Dieresissmall", "Brevesmall", "Caronsmall", "Dotaccentsmall",
  "Macronsmall", "figuredash", "hypheninferior", "Ogoneksmall", "Ringsmall",
  "Cedillasmall", "questiondownsmall", "oneeighth", "threeeighths",
  "fiveeighths", "seveneighths", "onethird", "twothirds", "zerosuperior",
  "foursuperior", "fivesuperior", "sixsuperior", "sevensuperior",
  "eightsuperior", "ninesuperior", "zeroinferior", "oneinferior", "twoinferior",
  "threeinferior", "fourinferior", "fiveinferior", "sixinferior",
  "seveninferior", "eightinferior", "nineinferior", "centinferior",
  "dollarinferior", "periodinferior", "commainferior", "Agravesmall",
  "Aacutesmall", "Acircumflexsmall", "Atildesmall", "Adieresissmall",
  "Aringsmall", "AEsmall", "Ccedillasmall", "Egravesmall", "Eacutesmall",
  "Ecircumflexsmall", "Edieresissmall", "Igravesmall", "Iacutesmall",
  "Icircumflexsmall", "Idieresissmall", "Ethsmall", "Ntildesmall",
  "Ogravesmall", "Oacutesmall", "Ocircumflexsmall", "Otildesmall",
  "Odieresissmall", "OEsmall", "Oslashsmall", "Ugravesmall", "Uacutesmall",
  "Ucircumflexsmall", "Udieresissmall", "Yacutesmall", "Thornsmall",
  "Ydieresissmall", "001.000", "001.001", "001.002", "001.003", "Black", "Bold",
  "Book", "Light", "Medium", "Regular", "Roman", "Semibold"
]

# The 391 names as one string and where each starts: a const array of strings
# is a literal and a string header per name in the binary, and this is 4.8 KB
# less of the ESP32-S3 image. Only the packing below reads the array.
proc packCffStandardStrings(): (string, array[cffStandardStrings.len + 1, uint16]) =
  for i, name in cffStandardStrings:
    result[1][i] = result[0].len.uint16
    result[0].add name
  result[1][cffStandardStrings.len] = result[0].len.uint16

const
  cffStandardStringsPacked = packCffStandardStrings()
  cffStandardStringBytes = cffStandardStringsPacked[0]
  cffStandardStringStarts = cffStandardStringsPacked[1]

const TOP_DICT_META = {
  0: "version",
  1: "notice",
  2: "fullName",
  3: "familyName",
  4: "weight",
  5: "fontBBox",

  13: "uniqueId",
  14: "xuid",
  15: "charset",
  16: "encoding",
  17: "charStrings",
  18: "private",

  1200: "copyright",
  1201: "isFixedPitch",
  1202: "italicAngle",
  1203: "underlinePosition",
  1204: "underlineThickness",
  1205: "paintType",
  1206: "charstringType",
  1207: "fontMatrix",
  1208: "strokeWidth",
  1230: "ros",
  1231: "cidFontVersion",
  1232: "cidFontRevision",
  1233: "cidFontType",
  1234: "cidCount",
  1235: "uidBase",
  1236: "fdArray",
  1237: "fdSelect",
  1238: "fontName",
}.toTable

const PRIVATE_DICT_META = {
  19: "subrs",
  20: "defaultWidthX",
  21: "nominalWidthX",
}.toTable

proc shift[T](s: var seq[T]): T =
  ## Pops from the front.
  result = s[0]
  s.delete(0)

const
  CffMaxSubrDepth = 10
    ## Type 2 charstrings nest subroutine calls ten deep at most.
  CffMaxOperators = 65536
    ## Operators one glyph may run, subroutines included: a real glyph runs
    ## hundreds, and a broken font whose subroutines call each other over and
    ## over must not keep a thread busy for ever.

proc cffPop(stack: var seq[float32]): float32 =
  ## The last operand: a charstring that asks for one with none there is
  ## broken (the reader runs with the checks off in a release).
  if stack.len == 0:
    failPixie("Invalid CFF charstring: operand stack is empty")
  stack.pop()

proc cffShift(stack: var seq[float32]): float32 =
  ## The first operand; see `cffPop`.
  if stack.len == 0:
    failPixie("Invalid CFF charstring: operand stack is empty")
  stack.shift()

template cffNeed(code: string, i, n: int) =
  ## `n` operand bytes at `i`, inside the charstring.
  if i + n > code.len:
    failPixie("Invalid CFF charstring: operand past its end")

proc calcCFFSubroutineBias(subrs: seq[string]): int =
  if subrs.len < 1240:
    107
  elif subrs.len < 33900:
    1131
  else:
    32768

proc parseCFFCharstring(cff: CffTable, code: string, glyphIndex: int): Path =

  var p = newPath()
  var stack: seq[float32]
  var nStems = 0
  var haveWidth = false
  var x = 0f
  var y = 0f

  var
    subrs: seq[string]
    subrsBias: int
    defaultWidthX: int
    nominalWidthX: int

  if cff.isCID:
    if glyphIndex < 0 or glyphIndex >= cff.topDict.fdSelectSeq.len:
      failPixie("Invalid CFF font: glyph has no FDSelect entry")
    let fdIndex = cff.topDict.fdSelectSeq[glyphIndex]
    if fdIndex < 0 or fdIndex >= cff.topDict.fdArraySeq.len:
      failPixie("Invalid CFF font: FDSelect names no FD")
    let fdDict = cff.topDict.fdArraySeq[fdIndex]
    subrs = fdDict.subrIndex
    subrsBias = calcCFFSubroutineBias(subrs)
    defaultWidthX = fdDict.defaultWidthX
    nominalWidthX = fdDict.nominalWidthX
  else:
    subrs = cff.topDict.subrIndex
    subrsBias = cff.topDict.subrsBias
    defaultWidthX = cff.topDict.defaultWidthX
    nominalWidthX = cff.topDict.nominalWidthX

  var width = defaultWidthX.float32

  proc parseStems() =
    # The number of stem operators on the stack is always even.
    # If the value is uneven, that means a width is specified.
    if stack.len mod 2 != 0 and not haveWidth:
      width = stack.shift() + nominalWidthX.float32
    nStems += stack.len shr 1
    stack.setLen(0)
    haveWidth = true

  var
    depth = 0
    operators = 0

  proc parse(code: string) =
    if depth > CffMaxSubrDepth:
      failPixie("Invalid CFF charstring: subroutines nested too deep")
    inc depth
    defer: dec depth

    var i = 0
    while i < code.len:
      var v = code.readUint8(i).int
      inc i
      inc operators
      if operators > CffMaxOperators:
        failPixie("Invalid CFF charstring: too long")
      case v:

      of 1, 3: # hstem vstem
        parseStems()

      of 4: # vmoveto
        if stack.len > 1 and not haveWidth:
          width = stack.cffShift() + nominalWidthX.float32
          haveWidth = true
        y += stack.cffPop()
        p.moveTo(x, y)

      of 5: # rlineto
        while stack.len > 0:
          x += stack.cffShift()
          y += stack.cffShift()
          p.lineTo(x, y)

      of 6: # hlineto
        while stack.len > 0:
          x += stack.cffShift()
          p.lineTo(x, y)
          if stack.len == 0:
            break
          y += stack.cffShift()
          p.lineTo(x, y)

      of 7: # vlineto
        while stack.len > 0:
          y += stack.cffShift()
          p.lineTo(x, y)
          if stack.len == 0:
            break
          x += stack.cffShift()
          p.lineTo(x, y)

      of 8: # rrcurveto
        while stack.len > 0:
          let
            c1x = x + stack.cffShift()
            c1y = y + stack.cffShift()
            c2x = c1x + stack.cffShift()
            c2y = c1y + stack.cffShift()
          x = c2x + stack.cffShift()
          y = c2y + stack.cffShift()
          p.bezierCurveTo(c1x, c1y, c2x, c2y, x, y)

      of 10: # callsubr
        let codeIndex = stack.cffPop().int + subrsBias
        if codeIndex < 0 or codeIndex >= subrs.len:
          failPixie("Invalid CFF charstring: no such subroutine")
        let subrCode = subrs[codeIndex]
        if subrCode.len > 0:
          parse(subrCode)

      of 11: # return
        return

      of 14: # endchar
        if stack.len > 2 and not haveWidth:
          width = stack.cffShift() + nominalWidthX.float32
          haveWidth = true
        p.closePath()

      of 18: # hstemhm
        parseStems()

      of 19, 20: # hintmask, cntrmask
        parseStems()
        i += (nStems + 7) shr 3

      of 21: # rmoveto
        if stack.len > 2 and not haveWidth:
          width = stack.cffShift() + nominalWidthX.float32
          haveWidth = true
        y += stack.cffPop()
        x += stack.cffPop()
        p.moveTo(x, y)

      of 22: # hmoveto
        if stack.len > 1 and not haveWidth:
          width = stack.cffShift() + nominalWidthX.float32
          haveWidth = true
        x += stack.cffPop()
        p.moveTo(x, y)

      of 23: # vstemhm
        parseStems()

      of 24: # rcurveline
        while stack.len > 2:
          let
            c1x = x + stack.cffShift()
            c1y = y + stack.cffShift()
            c2x = c1x + stack.cffShift()
            c2y = c1y + stack.cffShift()
          x = c2x + stack.cffShift()
          y = c2y + stack.cffShift()
          p.bezierCurveTo(c1x, c1y, c2x, c2y, x, y)
        x += stack.cffShift()
        y += stack.cffShift()
        p.lineTo(x, y)

      of 25: # rlinecurve
        while stack.len > 6:
          x += stack.cffShift()
          y += stack.cffShift()
          p.lineTo(x, y)
        let
          c1x = x + stack.cffShift()
          c1y = y + stack.cffShift()
          c2x = c1x + stack.cffShift()
          c2y = c1y + stack.cffShift()
        x = c2x + stack.cffShift()
        y = c2y + stack.cffShift()
        p.bezierCurveTo(c1x, c1y, c2x, c2y, x, y)

      of 26: # vvcurveto
        if stack.len mod 2 != 0:
          x += stack.cffShift()
        while stack.len > 0:
          let
            c1x = x
            c1y = y + stack.cffShift()
            c2x = c1x + stack.cffShift()
            c2y = c1y + stack.cffShift()
          x = c2x
          y = c2y + stack.cffShift()
          p.bezierCurveTo(c1x, c1y, c2x, c2y, x, y)

      of 27: # hhcurveto
        if stack.len mod 2 != 0:
          y += stack.cffShift()
        while stack.len > 0:
          let
            c1x = x + stack.cffShift()
            c1y = y
            c2x = c1x + stack.cffShift()
            c2y = c1y + stack.cffShift()
          x = c2x + stack.cffShift()
          y = c2y
          p.bezierCurveTo(c1x, c1y, c2x, c2y, x, y)

      of 28: # shortint
        code.cffNeed(i, 2)
        let value = code.readInt16(i).swap().float32
        stack.add(value)
        i += 2

      of 29: # callgsubr
        let codeIndex =
          stack.cffPop().int + calcCFFSubroutineBias(cff.globalSubrIndex)
        if codeIndex < 0 or codeIndex >= cff.globalSubrIndex.len:
          failPixie("Invalid CFF charstring: no such subroutine")
        let subrCode = cff.globalSubrIndex[codeIndex]
        if subrCode.len > 0:
          parse(subrCode)

      of 30: # vhcurveto
        while stack.len > 0:
          block:
            let
              c1x = x
              c1y = y + stack.cffShift()
              c2x = c1x + stack.cffShift()
              c2y = c1y + stack.cffShift()
            x = c2x + stack.cffShift()
            y = c2y + (if stack.len == 1: stack.cffShift() else: 0)
            p.bezierCurveTo(c1x, c1y, c2x, c2y, x, y)
          if stack.len == 0:
            break
          block:
            let
              c1x = x + stack.cffShift()
              c1y = y
              c2x = c1x + stack.cffShift()
              c2y = c1y + stack.cffShift()
            y = c2y + stack.cffShift()
            x = c2x + (if stack.len == 1: stack.cffShift() else: 0)
            p.bezierCurveTo(c1x, c1y, c2x, c2y, x, y)

      of 31: # hvcurveto
        while stack.len > 0:
          block:
            let
              c1x = x + stack.cffShift()
              c1y = y
              c2x = c1x + stack.cffShift()
              c2y = c1y + stack.cffShift()
            y = c2y + stack.cffShift()
            x = c2x + (if stack.len == 1: stack.cffShift() else: 0)
            p.bezierCurveTo(c1x, c1y, c2x, c2y, x, y)
          if stack.len == 0:
            break
          block:
            let
              c1x = x
              c1y = y + stack.cffShift()
              c2x = c1x + stack.cffShift()
              c2y = c1y + stack.cffShift()
            x = c2x + stack.cffShift()
            y = c2y + (if stack.len == 1: stack.cffShift() else: 0)
            p.bezierCurveTo(c1x, c1y, c2x, c2y, x, y)

      else:
        if v < 32:
          failUnsupported("CFF unknown operator: " & $v)
        elif v < 247:
          stack.add(float32(v - 139))
        elif v < 251:
          code.cffNeed(i, 1)
          let b1 = code.readUint8(i).int
          i += 1
          stack.add(float32((v - 247) * 256 + b1 + 108))
        elif v < 255:
          code.cffNeed(i, 1)
          let b1 = code.readUint8(i).int
          i += 1
          stack.add(float32(-(v - 251) * 256 - b1 - 108))
        else:
          #failUnsupported("test me")
          code.cffNeed(i, 4)
          let
            b1 = code.readUint8(i + 0).int
            b2 = code.readUint8(i + 1).int
            b3 = code.readUint8(i + 2).int
            b4 = code.readUint8(i + 3).int
          i += 4
          stack.add(
            ((b1 shl 24) or (b2 shl 16) or (b3 shl 8) or b4).float32 / 65536f)

  parse(code)
  return p

proc parseCFFTable(buf: string, offset: int, maxp: MaxpTable): CFFTable =
  buf.eofCheck(offset + 32)

  result = CFFTable()
  result.header = CFFHeader()
  result.header.formatMajor = buf.readUint8(offset + 0)
  result.header.formatMinor = buf.readUint8(offset + 1)
  result.header.size = buf.readUint8(offset + 2)
  result.header.offsetSize = buf.readUint8(offset + 3)

  var indexOffset = offset + 4
  # contains names of the fonts
  result.nameIndex = buf.parseCFFIndex(indexOffset, true)
  result.topDictIndex = buf.parseCFFIndex(indexOffset)
  # contains names of glyphs
  result.stringIndex = buf.parseCFFIndex(indexOffset, true)
  # contains binary glyphs
  result.globalSubrIndex = buf.parseCFFIndex(indexOffset)

  # Parse a `CFF` DICT object.
  # A dictionary contains key-value pairs in a compact tokenized format.
  proc parseCFFDict(data: string, start, stop: int): seq[(int, seq[float64])] =
    var entries: seq[(int, seq[float64])]
    var operands: seq[float64]
    var relativeOffset = start
    var size = data.len
    while relativeOffset < size:
      var op = data.readUint8(relativeOffset).int
      inc relativeOffset
      if op <= 21:
        # Two-byte operators have an initial escape byte of 12.
        if op == 12:
          op = 1200 + data.readUint8(relativeOffset).int
          inc relativeOffset
        entries.add((op, operands))
        operands.setLen(0)
      else:
        # Since the operands (values) come before the operators (keys), we store
        # all operands in a list until we encounter an operator.

        proc parseFloatOperand(): float64 =
          var s = ""
          var eof = 15
          var lookup = [
            "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
            ".", "E", "E-", "null", "-"
          ]
          while true:
            var b = data.readUint8(relativeOffset).int
            inc relativeOffset
            var n1 = b shr 4
            var n2 = b and 15
            if n1 == eof:
              break
            s.add lookup[n1]
            if n2 == eof:
              break
            s.add lookup[n2]
          try:
            return parseFloat(s)
          except ValueError:
            failUnsupported("float " & s)

        proc parseOperand(b0: int): float64 =
          var b1: int
          var b2: int
          var b3: int
          var b4: int
          if b0 == 28:
            b1 = data.readUint8(relativeOffset).int
            inc relativeOffset
            b2 = data.readUint8(relativeOffset).int
            inc relativeOffset
            return float64(b1 shl 8 or b2)

          if b0 == 29:
            b1 = data.readUint8(relativeOffset).int
            inc relativeOffset
            b2 = data.readUint8(relativeOffset).int
            inc relativeOffset
            b3 = data.readUint8(relativeOffset).int
            inc relativeOffset
            b4 = data.readUint8(relativeOffset).int
            inc relativeOffset
            return float64(cast[int32](
              b1 shl 24 or b2 shl 16 or b3 shl 8 or b4))

          if b0 == 30:
            return parseFloatOperand()

          if b0 >= 32 and b0 <= 246:
            return float64(b0 - 139)

          if b0 >= 247 and b0 <= 250:
            b1 = data.readUint8(relativeOffset).int
            inc relativeOffset
            return float64((b0 - 247) * 256 + b1 + 108)

          if b0 >= 251 and b0 <= 254:
            b1 = data.readUint8(relativeOffset).int
            inc relativeOffset
            return float64(-(b0 - 251) * 256 - b1 - 108)

          failUnsupported("Invalid b0 " & $b0)

        let operand = parseOperand(op)
        if operand == 4294965216.0: quit()
        operands.add(operand)

    return entries

  proc interpretDict(
    entries: seq[(int, seq[float64])],
    meta: Table[int, string],
    strings: seq[string]
  ): Table[string, seq[float64]] =
    for e in entries:
      if e[0] notin meta:
        #failUnsupported("CFF unknown op: " & $e[0])
        continue
      let key = meta[e[0]]
      if key in result:
        failUnsupported("CFF duplicate key: " & key)
      result[key] = e[1]

  # Parse the CFF top dictionary. A CFF table can contain multiple fonts, each
  # with their own top dictionary. The top dictionary contains the essential
  # metadata for the font, together with the private dictionary.
  proc parseCFFTopDict(
    data: string,
    strings: seq[string]
  ): Table[string, seq[float64]] =
    var entries = parseCFFDict(data, 0, data.len)
    return interpretDict(entries, TOP_DICT_META, strings)

  proc parseCFFPrivateDict(
    data: string,
    strings: seq[string]
  ): Table[string, seq[float64]] =
    var entries = parseCFFDict(data, 0, data.len)
    return interpretDict(entries, PRIVATE_DICT_META, strings)

  proc getCFFString(strings: seq[string], index: int): string =
    if index <= 390:
      cffStandardStringBytes.substr(cffStandardStringStarts[index].int,
        cffStandardStringStarts[index + 1].int - 1)
    else:
      if index - 391 < strings.len:
        strings[index - 391]
      else:
        ""

  # "Top DICT"s found using an INDEX list.
  proc gatherCFFTopDicts(
    cff: CFFTable,
    maxp: MaxpTable,
    data: string,
    start: int,
    cffIndex,
    strings: seq[string]
  ): seq[CFFTopDict] =
    for iTopDict in 0 ..< cffIndex.len:
      let
        cffTopDict = CFFTopDict()
        topDictData = cffIndex[iTopDict]
        topDict = parseCFFTopDict(topDictData, strings)

      proc getInt(
        topDict: Table[string, seq[float64]],
        key: string,
        default: int
      ): int =
        if key in topDict:
          topDict[key][0].int
        else:
          default

      proc getStr(
        topDict: Table[string, seq[float64]],
        key: string,
        default: string
      ): string =
        if key in topDict:
          let index = topDict[key][0].int
          strings.getCFFString(index)
        else:
          default

      proc getArr[N: int](
        topDict: Table[string, seq[float64]],
        key: string,
        default: array[N, float32]
      ): array[N, float32] =
        if key in topDict:
          for i in 0 ..< result.len:
            result[i] = topDict[key][i].float32
        else:
          return default

      proc getArrStr[N: int](
        topDict: Table[string, seq[float64]],
        key: string,
        default: array[N, string],
        strings: seq[string]
      ): array[N, string] =
        if key in topDict:
          for i in 0 ..< result.len:
            let index = topDict[key][i].int
            result[i] = getCFFString(strings, index)
        else:
          return default

      cffTopDict.charStrings = topDict.getInt("charStrings", 0)
      cffTopDict.charset = topDict.getInt("charset", 0)
      cffTopDict.charstringType = topDict.getInt("charstringType", 2)
      cffTopDict.cidCount = topDict.getInt("cidCount", 8720)
      cffTopDict.cidFontRevision = topDict.getInt("cidCount", 0)
      cffTopDict.cidFontType = topDict.getInt("cidFontType", 0)
      cffTopDict.cidFontVersion = topDict.getInt("cidFontType", 0)
      cffTopDict.copyright = topDict.getStr("copyright", "")
      cffTopDict.encoding = topDict.getInt("encoding", 0)
      cffTopDict.familyName = topDict.getStr("familyName", "")
      cffTopDict.fdArray = topDict.getInt("fdArray", 0)
      cffTopDict.fdSelect = topDict.getInt("fdSelect", 0)
      cffTopDict.fontBBox = topDict.getArr("fontBBox", [0f, 0f, 0f, 0f])
      cffTopDict.fontMatrix = topDict.getArr("fontMatrix",
        [0.001f, 0f, 0f, 0.001f, 0f, 0f])
      cffTopDict.fontName = topDict.getStr("fontName", "")
      cffTopDict.fullName = topDict.getStr("fullName", "")
      cffTopDict.isFixedPitch = topDict.getInt("isFixedPitch", 0)
      cffTopDict.italicAngle = topDict.getInt("isFixedPitch", 0)
      cffTopDict.notice = topDict.getStr("notice", "")
      cffTopDict.paintType = topDict.getInt("paintType", 0)
      cffTopDict.private = topDict.getArr("private", [0f, 0f])
      var privateSize = cffTopDict.private[0].int
      var privateOffset = cffTopDict.private[1].int
      if privateOffset != 0:
        var privateDict = parseCFFPrivateDict(
          buf[privateOffset + start ..< privateOffset + start + privateSize],
          strings
        )
        cffTopDict.defaultWidthX = privateDict.getInt("defaultWidthX", 0)
        cffTopDict.nominalWidthX = privateDict.getInt("nominalWidthX", 0)
        cffTopDict.subrs = privateDict.getInt("subrs", 0)
        if cffTopDict.subrs > 0:
          var subrOffset = cffTopDict.private[1].int + cffTopDict.subrs
          var subrOffset2 = subrOffset + offset
          cffTopDict.subrIndex = buf.parseCFFIndex(subrOffset2)

      cffTopDict.ros = topDict.getArrStr("ros", ["", "", ""], strings)
      cffTopDict.strokeWidth = topDict.getInt("strokeWidth", 0)
      cffTopDict.uidBase = topDict.getInt("uidBase", 0)
      cffTopDict.underlinePosition = topDict.getInt("underlinePosition", -100)
      cffTopDict.underlineThickness = topDict.getInt("underlineThickness", 50)
      cffTopDict.uniqueId = topDict.getInt("uniqueId", 0)
      cffTopDict.version = topDict.getStr("version", "")
      cffTopDict.weight = topDict.getStr("weight", "")
      result.add(cffTopDict)

  let topDicts = result.gatherCFFTopDicts(maxp,
    buf, offset, result.topDictIndex, result.stringIndex)
  if topDicts.len == 0:
    failUnsupported("CFF no topDict")
  if topDicts.len > 1:
    failUnsupported("CFF multiple topDict")
  result.topDict = topDicts[0]

  if result.topDict.ros[0] != "" and result.topDict.ros[1] != "":
    result.isCID = true

    var fdArrayOffset = result.topDict.fdArray + offset
    var fdSelectOffset = result.topDict.fdSelect + offset
    if fdArrayOffset == 0 or fdSelectOffset == 0:
      failUnsupported("CFF CID tables are missing")

    var fdArrayIndex = parseCFFIndex(buf, fdArrayOffset)
    result.topDict.fdArraySeq = result.gatherCFFTopDicts(
      maxp, buf, offset, fdArrayIndex, result.stringIndex
    )

    proc parseCFFFDSelect(buf: string, start, nGlyphs, fdArrayCount: int): seq[int] =

      var at = start
      var format = buf.readUint8(at)
      inc at

      if format == 3:
        # Ranges
        var nRanges = buf.readUint16(at).swap().int
        at += 2
        var first = buf.readUint16(at).swap().int
        at += 2
        if first != 0:
          failUnsupported("CFF Table CID Font FDSelect format 3 range has bad initial GID")

        var next = 0
        for iRange in 0 ..< nRanges:
          var fdIndex = buf.readUint8(at).int
          inc at
          next = buf.readUint16(at).swap().int
          at += 2
          if fdIndex >= fdArrayCount:
            failUnsupported("CFF table CID Font FDSelect has bad FD index value")
          if next > nGlyphs:
            failUnsupported("CFF Table CID Font FDSelect format 3 range has bad GID")

          while first < next:
            result.add(fdIndex)
            inc first
          first = next

        if next != nGlyphs:
          failUnsupported("CFF Table CID Font FDSelect format 3 range has bad final GID")

      else:
        failUnsupported("CFF Table CID Font FDSelect format")

    result.topDict.fdSelectSeq = parseCFFFDSelect(
      buf, fdSelectOffset, maxp.numGlyphs.int, result.topDict.fdArraySeq.len)

  if result.topDict.subrs != 0:
    var subrOffset =
      offset + result.topDict.private[1].int + result.topDict.subrs
    result.topDict.subrIndex = buf.parseCFFIndex(subrOffset)
    result.topDict.subrsBias = calcCFFSubroutineBias(result.topDict.subrIndex)

  # proc parseCFFIndexLowMemory(buf: string, offset: int): seq[int] =
  #   proc getOffset(dataView: string, offset, offSize: int): int =
  #     var v = 0
  #     for i in 0 ..< offSize:
  #       v = v shl 8
  #       v += dataView.readUint8(offset + i).int
  #     return v
  #   let count = buf.readUint16(offset).swap().int
  #   var objectOffset = 0
  #   if count != 0:
  #     var offsetSize = buf.readUint8(offset + 2).int
  #     objectOffset = offset + ((count + 1) * offsetSize) + 2
  #     var pos = offset + 3
  #     for i in 0 .. count:
  #       let offsetValue = buf.getOffset(pos, offsetSize)
  #       result.add offsetValue
  #       pos += offsetSize

  # let charStringsIndex = parseCFFIndexLowMemory(
  #   buf, offset + result.topDict.charStrings)
  # proc parseCFFCharset(
  #   buf: string,
  #   offset: int,
  #   nGlyphs: int,
  #   stringIndex: seq[string]
  # ): seq[string] =
  #   # The .notdef glyph is implied
  #   var charset = @[".notdef"]
  #   var nGlyphs = nGlyphs - 1
  #   var pos = offset
  #   var format = buf.readUint8(pos)
  #   inc pos
  #   if format == 2:
  #     while charset.len <= nGlyphs:
  #       var
  #         sid = buf.readUint16(pos).swap().int
  #       pos += 2
  #       var
  #         count = buf.readUint16(pos).swap().int
  #       pos += 2
  #       for i in 0 .. count:
  #         charset.add(getCFFString(stringIndex, sid))
  #         if charset.len >= nGlyphs:
  #           break
  #         sid += 1
  #   else:
  #     failUnsupported("CFF charset format: " & $format)

  # # Why do we need this anyways?
  # # let nGlyphs = charStringsIndex.len
  # #var charset = parseCFFCharset(
  # #  buf, offset + result.topDict.charset, nGlyphs, result.stringIndex.objects)

  var start = offset + result.topDict.charStrings
  result.charIndex = buf.parseCFFIndexOffsets(start)

# proc parseLangSys(buf: string, offset: int): LangSys =
#   var i = offset

#   buf.eofCheck(i + 6)

#   result.lookupOrderOffset = buf.readUint16(i + 0).swap()
#   result.requiredFeatureIndex = buf.readUint16(i + 2).swap()
#   result.featureIndexCount = buf.readUint16(i + 4).swap()
#   i += 6

#   buf.eofCheck(i + 2 * result.featureIndexCount.int)

#   result.featureIndices = buf.readUint16Seq(i, result.featureIndexCount.int)

# proc parseScript(buf: string, offset: int): Script =
#   var i = offset

#   buf.eofCheck(i + 4)

#   result.defaultLangSysOffset = buf.readUint16(i + 0).swap()
#   result.langSysCount = buf.readUint16(i + 2).swap()
#   i += 4

#   buf.eofCheck(i + result.langSysCount.int * 6)

#   for _ in 0 ..< result.langSysCount.int:
#     var langSysRecord: LangSysRecord
#     langSysRecord.langSysTag = buf.readStr(i + 0, 4)
#     langSysRecord.langSysOffset = buf.readUint16(i + 4).swap()
#     langSysRecord.langSys = parseLangSys(
#       buf, offset + langSysRecord.langSysOffset.int
#     )
#     result.langSysRecords.add(langSysRecord)
#     i += 6

# proc parseScriptList(buf: string, offset: int): ScriptList =
#   var i = offset

#   buf.eofCheck(i + 2)

#   result.scriptCount = buf.readUint16(i + 0).swap()
#   i += 2

#   buf.eofCheck(i + 6 * result.scriptCount.int)

#   for _ in 0 ..< result.scriptCount.int:
#     var scriptRecord: ScriptRecord
#     scriptRecord.scriptTag = buf.readStr(i + 0, 4)
#     scriptRecord.scriptOffset = buf.readUint16(i + 4).swap()
#     scriptRecord.script = parseScript(
#       buf, offset + scriptRecord.scriptOffset.int
#     )
#     result.scriptRecords.add(scriptRecord)
#     i += 6

# proc parseFeature(buf: string, offset: int): Feature =
#   var i = offset

#   buf.eofCheck(i + 4)

#   result.featureParamsOffset = buf.readUint16(i + 0).swap()
#   result.lookupIndexCount = buf.readUint16(i + 2).swap()
#   i += 4

#   buf.eofCheck(i + 2 * result.lookupIndexCount.int)

#   result.lookupListIndices = buf.readUint16Seq(i, result.lookupIndexCount.int)

# proc parseFeatureList(buf: string, offset: int): FeatureList =
#   var i = offset

#   buf.eofCheck(i + 2)

#   result.featureCount = buf.readUint16(i + 0).swap()
#   i += 2

#   buf.eofCheck(i + 6 * result.featureCount.int)

#   for _ in 0 ..< result.featureCount.int:
#     var featureRecord: FeatureRecord
#     featureRecord.featureTag = buf.readStr(i + 0, 4)
#     featureRecord.featureOffset = buf.readUint16(i + 4).swap()
#     featureRecord.feature = parseFeature(
#       buf, offset + featureRecord.featureOffset.int
#     )
#     result.featureRecords.add(featureRecord)
#     i += 6

proc parseRangeRecord(buf: string, offset: int): RangeRecord =
  buf.eofCheck(offset + 6)

  result.startGlyphID = buf.readUint16(offset + 0).swap()
  result.endGlyphID = buf.readUint16(offset + 2).swap()
  result.startCoverageIndex = buf.readUint16(offset + 4).swap()

proc parseCoverage(buf: string, offset: int): Coverage =
  var i = offset

  buf.eofCheck(i + 4)

  result.coverageFormat = buf.readUint16(i + 0).swap()
  i += 2

  case result.coverageFormat:
    of 1:
      result.glyphCount = buf.readUint16(i + 0).swap()
      i += 2

      buf.eofCheck(i + result.glyphCount.int * 2)

      result.glyphArray = buf.readUint16Seq(i, result.glyphCount.int)

    of 2:
      result.rangeCount = buf.readUint16(i + 0).swap()
      i += 2

      result.rangeRecords.setLen(result.rangeCount.int)
      for j in 0 ..< result.rangeCount.int:
        result.rangeRecords[j] = parseRangeRecord(buf, i)
        i += 6

    else:
      failUnsupported("coverage format")

proc valueFormatSize(valueFormat: uint16): int =
  # countSetBits(valueFormat) * 2
  var
    n = valueFormat
    bitsSet: int
  while n > 0:
    n = (n and (n - 1))
    inc bitsSet
  bitsSet * 2

proc parseValueRecord(
  buf: string, offset: int, valueFormat: uint16
): ValueRecord =
  buf.eofCheck(offset + valueFormatSize(valueFormat))

  var i = offset
  if (valueFormat and 0b1) != 0:
    result.xPlacement = buf.readInt16(i).swap()
    i += 2
  if (valueFormat and 0b10) != 0:
    result.yPlacement = buf.readInt16(i).swap()
    i += 2
  if (valueFormat and 0b100) != 0:
    result.xAdvance = buf.readInt16(i).swap()
    i += 2
  if (valueFormat and 0b1000) != 0:
    result.yAdvance = buf.readInt16(i).swap()
    i += 2
  if (valueFormat and 0b10000) != 0:
    result.xPlaDeviceOffset = buf.readUint16(i).swap()
    i += 2
  if (valueFormat and 0b100000) != 0:
    result.yPlaDeviceOffset = buf.readUint16(i).swap()
    i += 2
  if (valueFormat and 0b1000000) != 0:
    result.xAdvDeviceOffset = buf.readUint16(i).swap()
    i += 2
  if (valueFormat and 0b10000000) != 0:
    result.yAdvDeviceOffset = buf.readUint16(i).swap()
    i += 2

proc parsePairValueRecord(
  buf: string, offset: int, valueFormat1, valueFormat2: uint16
): PairValueRecord =
  var i = offset

  buf.eofCheck(i + 2)

  result.secondGlyph = buf.readUint16(i + 0).swap()
  i += 2

  result.valueRecord1 = parseValueRecord(buf, i, valueFormat1)
  i += valueFormatSize(valueFormat1)
  result.valueRecord2 = parseValueRecord(buf, i, valueFormat2)

proc parsePairSet(
  buf: string, offset: int, valueFormat1, valueFormat2: uint16
): PairSet =
  var i = offset

  buf.eofCheck(i + 2)

  result.pairValueCount = buf.readUint16(i + 0).swap()
  i += 2

  let pairValueRecordSize =
    2 + valueFormatSize(valueFormat1) + valueFormatSize(valueFormat2)

  result.pairValueRecords.setLen(result.pairValueCount.int)
  for j in 0 ..< result.pairValueCount.int:
    result.pairValueRecords[j] =
      parsePairValueRecord(buf, i, valueFormat1, valueFormat2)
    i += pairValueRecordSize

proc parseClass2Record(
  buf: string, offset: int, valueFormat1, valueFormat2: uint16
): Class2Record =
  var i = offset

  buf.eofCheck(
    i + valueFormatSize(valueFormat1) + valueFormatSize(valueFormat2)
  )

  result.valueRecord1 = parseValueRecord(buf, i, valueFormat1)
  i += valueFormatSize(valueFormat1)
  result.valueRecord2 = parseValueRecord(buf, i, valueFormat2)

proc parseClass1Record(
  buf: string, offset: int, valueFormat1, valueFormat2, class2Count: uint16
): Class1Record =
  var i = offset

  result.class2Records.setLen(class2Count.int)
  for j in 0 ..< class2Count.int:
    result.class2Records[j] =
      parseClass2Record(buf, i, valueFormat1, valueFormat2)
    i += valueFormatSize(valueFormat1) + valueFormatSize(valueFormat2)

proc parseClassRangeRecord(
  buf: string, offset: int
): ClassRangeRecord =
  buf.eofCheck(offset + 6)

  result.startGlyphID = buf.readUint16(offset + 0).swap()
  result.endGlyphID = buf.readUint16(offset + 2).swap()
  result.class = buf.readUint16(offset + 4).swap()

proc parseClassDef(buf: string, offset: int): ClassDef =
  var i = offset

  buf.eofCheck(i + 2)

  result.classFormat = buf.readUint16(i + 0).swap()
  i += 2

  case result.classFormat:
    of 1:
      buf.eofCheck(i + 4)

      result.startGlyphID = buf.readUint16(i + 0).swap()
      result.glyphCount = buf.readUint16(i + 2).swap()
      i += 4

      buf.eofCheck(i + result.glyphCount.int * 2)

      result.classValueArray = buf.readUint16Seq(i + 0, result.glyphCount.int)
    of 2:
      buf.eofCheck(i + 2)

      result.classRangeCount = buf.readUint16(i + 0).swap()
      i += 2

      result.classRangeRecords.setLen(result.classRangeCount.int)
      for j in 0 ..< result.classRangeCount.int:
        result.classRangeRecords[j] = parseClassRangeRecord(buf, i)
        i += 6
    else:
      failUnsupported("class format")

proc pairKey(first, second: uint16): uint32 {.inline.} =
  (first.uint32 shl 16) or second.uint32

proc keepPairs(pairPos: PairPos, pairs: seq[(uint32, int16)]) =
  ## The pairs, sorted by key, as pairPos.pairKeys and pairValues; for a pair
  ## given twice the last one wins, as it did in a table.
  var order = newSeq[uint64](pairs.len)
  for k in 0 ..< pairs.len:
    order[k] = (pairs[k][0].uint64 shl 32) or k.uint64
  order.sort()
  pairPos.pairKeys = newSeqOfCap[uint32](order.len)
  pairPos.pairValues = newSeqOfCap[int16](order.len)
  for k in 0 ..< order.len:
    let key = (order[k] shr 32).uint32
    if k + 1 < order.len and (order[k + 1] shr 32).uint32 == key:
      continue
    pairPos.pairKeys.add key
    pairPos.pairValues.add pairs[(order[k] and 0xffffffff'u64).int][1]

proc adjustment(pairPos: PairPos, key: uint32, value: var int16): bool =
  var
    lo = 0
    hi = pairPos.pairKeys.high
  while lo <= hi:
    let mid = (lo + hi) div 2
    let at = pairPos.pairKeys[mid]
    if at < key: lo = mid + 1
    elif at > key: hi = mid - 1
    else:
      value = pairPos.pairValues[mid]
      return true

proc covers(coverage: Coverage, glyphId: uint16): bool =
  ## Whether `glyphId` is in the coverage table: its glyphs (format 1) or
  ## ranges (format 2) are sorted, so a binary search.
  case coverage.coverageFormat:
    of 1:
      var
        lo = 0
        hi = coverage.glyphArray.high
      while lo <= hi:
        let mid = (lo + hi) div 2
        let at = coverage.glyphArray[mid]
        if at < glyphId: lo = mid + 1
        elif at > glyphId: hi = mid - 1
        else: return true
    of 2:
      var
        lo = 0
        hi = coverage.rangeRecords.high
      while lo <= hi:
        let mid = (lo + hi) div 2
        let r = coverage.rangeRecords[mid]
        if r.endGlyphID < glyphId: lo = mid + 1
        elif r.startGlyphID > glyphId: hi = mid - 1
        else: return true
    else:
      discard

proc classOf(classDef: ClassDef, glyphId: uint16): uint16 =
  ## The class `glyphId` is in, 0 for none.
  case classDef.classFormat:
    of 1:
      if glyphId >= classDef.startGlyphID and
          (glyphId - classDef.startGlyphID).int < classDef.classValueArray.len:
        result = classDef.classValueArray[glyphId - classDef.startGlyphID]
    of 2:
      var
        lo = 0
        hi = classDef.classRangeRecords.high
      while lo <= hi:
        let mid = (lo + hi) div 2
        let r = classDef.classRangeRecords[mid]
        if r.endGlyphID < glyphId: lo = mid + 1
        elif r.startGlyphID > glyphId: hi = mid - 1
        else: return r.class
    else:
      discard

proc parsePairPos(buf: string, offset: int): PairPos =
  var i = offset

  buf.eofCheck(i + 4)

  result = PairPos()
  result.posFormat = buf.readUint16(i + 0).swap()
  i += 2

  case result.posFormat:
    of 1: # Glyph ID pairs
      buf.eofCheck(i + 8)

      result.coverageOffset = buf.readUint16(i + 0).swap()
      result.valueFormat1 = buf.readUint16(i + 2).swap()
      result.valueFormat2 = buf.readUint16(i + 4).swap()
      result.pairSetCount = buf.readUint16(i + 6).swap()
      i += 8

      buf.eofCheck(i + 2 * result.pairSetCount.int)

      let pairSetOffsets = buf.readUint16Seq(i + 0, result.pairSetCount.int)
      i += 2 * result.pairSetCount.int

      result.pairSets.setLen(result.pairSetCount.int)
      for j in 0 ..< result.pairSetCount.int:
        result.pairSets[j] = parsePairSet(
          buf,
          offset + pairSetOffsets[j].int,
          result.valueFormat1,
          result.valueFormat2
        )

      result.coverage = parseCoverage(buf, offset + result.coverageOffset.int)

      var pairs: seq[(uint32, int16)]
      if (result.valueFormat1 and 0b100) != 0:
        case result.coverage.coverageFormat:
          of 1:
            if result.coverage.glyphCount != result.pairSetCount:
              failUnsupported("pair set count")
            for ci, glyphId in result.coverage.glyphArray:
              if ci < 0 or ci >= result.pairSets.len:
                failUnsupported("pair set length")
              for pairValueRecord in result.pairSets[ci].pairValueRecords:
                if pairValueRecord.valueRecord1.xAdvance != 0:
                  pairs.add (pairKey(glyphId, pairValueRecord.secondGlyph),
                    pairValueRecord.valueRecord1.xAdvance)
          of 2:
            for rangeRecord in result.coverage.rangeRecords:
              var ci = rangeRecord.startCoverageIndex.int
              for glyphId in rangeRecord.startGlyphID .. rangeRecord.endGlyphID:
                if ci < 0 or ci >= result.pairSets.len:
                  failUnsupported("pair set length")
                for pairValueRecord in result.pairSets[ci].pairValueRecords:
                  if pairValueRecord.valueRecord1.xAdvance != 0:
                    pairs.add (pairKey(glyphId, pairValueRecord.secondGlyph),
                      pairValueRecord.valueRecord1.xAdvance)
                inc ci
          else:
            discard
      result.keepPairs(pairs)
      # The pair sets were only read to build the pairs; the lookup never
      # touches them again.
      result.pairSets = @[]
      result.pairSetOffsets = @[]
    of 2: # Class pairs
      buf.eofCheck(i + 14)

      result.coverageOffset = buf.readUint16(i + 0).swap()
      result.valueFormat1 = buf.readUint16(i + 2).swap()
      result.valueFormat2 = buf.readUint16(i + 4).swap()
      result.classDef1Offset = buf.readUint16(i + 6).swap()
      result.classDef2Offset = buf.readUint16(i + 8).swap()
      result.class1Count = buf.readUint16(i + 10).swap()
      result.class2Count = buf.readUint16(i + 12).swap()

      i += 14

      let class2RecordSize =
        valueFormatSize(result.valueFormat1) +
        valueFormatSize(result.valueFormat2)

      result.class1Records.setLen(result.class1Count.int)
      for j in 0 ..< result.class1Count.int:
        result.class1Records[j] = parseClass1Record(
          buf, i, result.valueFormat1, result.valueFormat2, result.class2Count
        )
        i += class2RecordSize * result.class2Count.int

      result.classDef1 = parseClassDef(buf, offset + result.classDef1Offset.int)
      result.classDef2 = parseClassDef(buf, offset + result.classDef2Offset.int)

      result.coverage = parseCoverage(buf, offset + result.coverageOffset.int)

      for classDef in [result.classDef1, result.classDef2]:
        for record in classDef.classRangeRecords:
          if record.startGlyphID > record.endGlyphID:
            failUnsupported("glyph out of bounds")
        if classDef.classFormat == 1 and
            classDef.classValueArray.len < classDef.glyphCount.int:
          failUnsupported("class value array")

      var pairs: seq[(uint32, int16)]
      if (result.valueFormat1 and 0b100) != 0:
        for class1, class1Record in result.class1Records:
          for class2, class2Record in class1Record.class2Records:
            if class2Record.valueRecord1.xAdvance != 0:
              pairs.add (pairKey(class1.uint16, class2.uint16),
                class2Record.valueRecord1.xAdvance)
      result.keepPairs(pairs)
      # class1Count x class2Count records of two ValueRecords each is the
      # bulk of a parsed typeface (Ubuntu-Regular: 1.6 MB of its 2 MB), and
      # what the kerning lookup needs from them is now the pairs above and
      # the class definitions (classOf). Drop the raw matrix; on a 16 MB
      # microcontroller a typeface cached for the life of the process must
      # not cost a fifth of the free heap.
      result.class1Records = @[]
    else:
      failUnsupported("pair pos format")

proc parseLookup(
  buf: string, offset: int, pairPosTables: var seq[PairPos]
): Lookup =
  var i = offset

  buf.eofCheck(i + 6)

  result.lookupType = buf.readUint16(i + 0).swap()
  result.lookupFlag = buf.readUint16(i + 2).swap()
  result.subTableCount = buf.readUint16(i + 4).swap()
  i += 6

  buf.eofCheck(i + 2 * result.subTableCount.int)

  result.subTableOffsets = buf.readUint16Seq(i, result.subTableCount.int)
  i += 2 * result.subTableCount.int

  if (result.lookupFlag and 0x0010) != 0: # USE_MARK_FILTERING_SET
    buf.eofCheck(i + 2)
    result.markFilteringSet = buf.readUint16(i).swap()

  for subTableOffset in result.subTableOffsets:
    # Pair positioning directly (type 2) or through an extension lookup
    # (type 9), which is where a big font keeps it: every FiraGO face's
    # kerning is there (upstream pixie 2911810; filefont.nim's
    # `readPairTables` and the indexed font's generator read it alike).
    var subTablePosition = offset + subTableOffset.int
    case result.lookupType:
    of 2:
      discard
    of 9:
      buf.eofCheck(subTablePosition + 8)
      if buf.readUint16(subTablePosition).swap() != 1:
        failUnsupported("positioning extension format")
      if buf.readUint16(subTablePosition + 2).swap() != 2:
        continue
      let extensionOffset = buf.readUint32(subTablePosition + 4).swap()
      if extensionOffset < 8 or
          extensionOffset.uint64 > (buf.len - subTablePosition).uint64:
        failUnsupported("positioning extension offset")
      subTablePosition += extensionOffset.int
    else:
      continue
    let pairPos = parsePairPos(buf, subTablePosition)
    if pairPos.pairKeys.len > 0:
      pairPosTables.add(pairPos)

proc parseLookupList(buf: string, offset: int): LookupList =
  var i = offset

  buf.eofCheck(i + 2)

  result.lookupCount = buf.readUint16(i + 0).swap()
  i += 2

  buf.eofCheck(i + 2 * result.lookupCount.int)

  result.lookupOffsets = buf.readUint16Seq(i, result.lookupCount.int)

  var pairPosTables: seq[PairPos]

  for lookupOffset in result.lookupoffsets:
    result.lookups.add(parseLookup(
      buf, offset + lookupOffset.int, pairPosTables)
    )

  result.pairPosTables = pairPosTables

proc parseGposTable(buf: string, offset: int): GPOSTable =
  var i = offset

  buf.eofCheck(i + 10)

  result = GPOSTable()
  result.majorVersion = buf.readUint16(i + 0).swap()
  result.minorVersion = buf.readUint16(i + 2).swap()
  result.scriptListOffset = buf.readUint16(i + 4).swap()
  result.featureListOffset = buf.readUint16(i + 6).swap()
  result.lookupListOffset = buf.readUint16(i + 8).swap()
  i += 10

  if result.majorVersion != 1:
    failUnsupported("Gpos major version")

  if result.minorVersion == 0:
    discard
  elif result.minorVersion == 1:
    buf.eofCheck(i + 4)
    result.featureVariationsOffset = buf.readUint32(i + 0).swap()
    i += 4
  else:
    failUnsupported("Gpos minor version")

  # result.scriptList = parseScriptList(buf, offset + result.scriptListOffset.int)
  # result.featureList =
  #   parseFeatureList(buf, offset + result.featureListOffset.int)

  result.lookupList =
    parseLookupList(buf, offset + result.lookupListOffset.int)

proc parsePostTable(buf: string, offset: int): PostTable =
  buf.eofCheck(offset + 14)

  result = PostTable()
  result.version = buf.readVersion16Dot16(offset + 0)
  result.italicAngle = buf.readFixed32(offset + 4)
  result.underlinePosition = buf.readInt16(offset + 8).swap()
  result.underlineThickness = buf.readInt16(offset + 10).swap()
  result.isFixedPitch = buf.readUint32(offset + 12).swap()

proc parseColrTable(buf: string, offset: int): ColrTable =
  ## https://learn.microsoft.com/en-us/typography/opentype/spec/colr
  ## Parses the version 0 base glyph and layer records. These are also
  ## present in version 1 tables as a fallback for the v1-only features.
  buf.eofCheck(offset + 14)

  result = ColrTable()
  result.version = buf.readUint16(offset + 0).swap()

  let
    numBaseGlyphRecords = buf.readUint16(offset + 2).swap().int
    baseGlyphRecordsOffset = buf.readUint32(offset + 4).swap().int
    layerRecordsOffset = buf.readUint32(offset + 8).swap().int
    numLayerRecords = buf.readUint16(offset + 12).swap().int

  var i = offset + layerRecordsOffset
  buf.eofCheck(i + numLayerRecords * 4)

  var layers = newSeq[ColrLayer](numLayerRecords)
  for j in 0 ..< numLayerRecords:
    layers[j].glyphId = buf.readUint16(i + 0).swap()
    layers[j].paletteIndex = buf.readUint16(i + 2).swap()
    i += 4

  i = offset + baseGlyphRecordsOffset
  buf.eofCheck(i + numBaseGlyphRecords * 6)

  for j in 0 ..< numBaseGlyphRecords:
    let
      glyphId = buf.readUint16(i + 0).swap()
      firstLayerIndex = buf.readUint16(i + 2).swap().int
      numLayers = buf.readUint16(i + 4).swap().int
    if firstLayerIndex + numLayers > layers.len:
      failUnsupported("COLR layer index")
    if numLayers > 0:
      result.baseGlyphs[glyphId] =
        layers[firstLayerIndex ..< firstLayerIndex + numLayers]
    i += 6

proc parseCpalTable(buf: string, offset: int): CpalTable =
  ## https://learn.microsoft.com/en-us/typography/opentype/spec/cpal
  buf.eofCheck(offset + 12)

  result = CpalTable()
  result.numPaletteEntries = buf.readUint16(offset + 2).swap()

  let
    numPalettes = buf.readUint16(offset + 4).swap().int
    numColorRecords = buf.readUint16(offset + 6).swap().int
    colorRecordsArrayOffset = buf.readUint32(offset + 8).swap().int

  buf.eofCheck(offset + 12 + numPalettes * 2)
  buf.eofCheck(offset + colorRecordsArrayOffset + numColorRecords * 4)

  for j in 0 ..< numPalettes:
    let firstColorIndex = buf.readUint16(offset + 12 + j * 2).swap().int
    if firstColorIndex + result.numPaletteEntries.int > numColorRecords:
      failUnsupported("CPAL color index")
    var
      palette = newSeq[ColorRGBA](result.numPaletteEntries.int)
      i = offset + colorRecordsArrayOffset + firstColorIndex * 4
    for k in 0 ..< result.numPaletteEntries.int:
      # Color records are stored as BGRA.
      palette[k] = rgba(
        buf.readUint8(i + 2),
        buf.readUint8(i + 1),
        buf.readUint8(i + 0),
        buf.readUint8(i + 3)
      )
      i += 4
    result.palettes.add(palette)

proc readBigMetrics(
  buf: string, offset: int, record: var BitmapGlyphRecord
) =
  ## Reads the first half of BigGlyphMetrics (the horizontal metrics).
  buf.eofCheck(offset + 8)
  record.hasBigMetrics = true
  record.height = buf.readUint8(offset + 0).int
  record.width = buf.readUint8(offset + 1).int
  record.bearingX = buf.readInt8(offset + 2).int
  record.bearingY = buf.readInt8(offset + 3).int

proc parseCbdtIndexSubTable(
  buf: string,
  strike: var BitmapStrike,
  subTableOffset, cbdtOffset, firstGlyphIndex, lastGlyphIndex: int
) =
  buf.eofCheck(subTableOffset + 8)

  let
    indexFormat = buf.readUint16(subTableOffset + 0).swap()
    imageFormat = buf.readUint16(subTableOffset + 2).swap()
    imageDataOffset = buf.readUint32(subTableOffset + 4).swap().int

  if imageFormat notin [17.uint16, 18, 19]:
    # Only the PNG image formats are supported, skip anything else.
    return

  let numGlyphsInRange = lastGlyphIndex - firstGlyphIndex + 1

  case indexFormat:
  of 1, 3: # Offsets array, uint32 or uint16
    let entrySize = if indexFormat == 1: 4 else: 2
    var i = subTableOffset + 8
    buf.eofCheck(i + (numGlyphsInRange + 1) * entrySize)
    for j in 0 ..< numGlyphsInRange:
      let (o1, o2) =
        if indexFormat == 1:
          (buf.readUint32(i + j * 4).swap().int,
           buf.readUint32(i + j * 4 + 4).swap().int)
        else:
          (buf.readUint16(i + j * 2).swap().int,
           buf.readUint16(i + j * 2 + 2).swap().int)
      if o2 > o1:
        strike.glyphs[(firstGlyphIndex + j).uint16] = BitmapGlyphRecord(
          imageFormat: imageFormat,
          dataOffset: cbdtOffset + imageDataOffset + o1,
          dataLen: o2 - o1
        )
  of 2: # All glyphs have the same data size and metrics
    buf.eofCheck(subTableOffset + 12)
    let imageSize = buf.readUint32(subTableOffset + 8).swap().int
    var record = BitmapGlyphRecord(imageFormat: imageFormat, dataLen: imageSize)
    buf.readBigMetrics(subTableOffset + 12, record)
    for j in 0 ..< numGlyphsInRange:
      record.dataOffset = cbdtOffset + imageDataOffset + j * imageSize
      strike.glyphs[(firstGlyphIndex + j).uint16] = record
  of 4: # Sparse glyph id and offset pairs
    buf.eofCheck(subTableOffset + 12)
    let numGlyphs = buf.readUint32(subTableOffset + 8).swap().int
    var i = subTableOffset + 12
    buf.eofCheck(i + (numGlyphs + 1) * 4)
    for j in 0 ..< numGlyphs:
      let
        glyphId = buf.readUint16(i + j * 4).swap()
        o1 = buf.readUint16(i + j * 4 + 2).swap().int
        o2 = buf.readUint16(i + j * 4 + 6).swap().int
      if o2 > o1:
        strike.glyphs[glyphId] = BitmapGlyphRecord(
          imageFormat: imageFormat,
          dataOffset: cbdtOffset + imageDataOffset + o1,
          dataLen: o2 - o1
        )
  of 5: # Sparse glyph ids, same data size and metrics
    buf.eofCheck(subTableOffset + 24)
    let imageSize = buf.readUint32(subTableOffset + 8).swap().int
    var record = BitmapGlyphRecord(imageFormat: imageFormat, dataLen: imageSize)
    buf.readBigMetrics(subTableOffset + 12, record)
    let numGlyphs = buf.readUint32(subTableOffset + 20).swap().int
    var i = subTableOffset + 24
    buf.eofCheck(i + numGlyphs * 2)
    for j in 0 ..< numGlyphs:
      record.dataOffset = cbdtOffset + imageDataOffset + j * imageSize
      strike.glyphs[buf.readUint16(i + j * 2).swap()] = record
  else:
    discard

proc parseCblcTable(buf: string, cblcOffset, cbdtOffset: int): CblcTable =
  ## https://learn.microsoft.com/en-us/typography/opentype/spec/cblc
  buf.eofCheck(cblcOffset + 8)

  let numSizes = buf.readUint32(cblcOffset + 4).swap().int

  result = CblcTable()

  var sizeOffset = cblcOffset + 8
  buf.eofCheck(sizeOffset + numSizes * 48)

  for s in 0 ..< numSizes:
    let
      indexSubTableArrayOffset = buf.readUint32(sizeOffset + 0).swap().int
      numberOfIndexSubTables = buf.readUint32(sizeOffset + 8).swap().int
      ppemX = buf.readUint8(sizeOffset + 44).int

    var strike = BitmapStrike(ppem: ppemX)

    var arrayOffset = cblcOffset + indexSubTableArrayOffset
    buf.eofCheck(arrayOffset + numberOfIndexSubTables * 8)
    for t in 0 ..< numberOfIndexSubTables:
      let
        firstGlyphIndex = buf.readUint16(arrayOffset + 0).swap().int
        lastGlyphIndex = buf.readUint16(arrayOffset + 2).swap().int
        additionalOffset = buf.readUint32(arrayOffset + 4).swap().int
      if lastGlyphIndex >= firstGlyphIndex:
        buf.parseCbdtIndexSubTable(
          strike,
          cblcOffset + indexSubTableArrayOffset + additionalOffset,
          cbdtOffset,
          firstGlyphIndex,
          lastGlyphIndex
        )
      arrayOffset += 8

    if strike.glyphs.len > 0:
      result.strikes.add(strike)

    sizeOffset += 48

proc parseSbixTable(buf: string, offset, numGlyphs: int): SbixTable =
  ## https://learn.microsoft.com/en-us/typography/opentype/spec/sbix
  buf.eofCheck(offset + 8)

  let numStrikes = buf.readUint32(offset + 4).swap().int

  result = SbixTable()

  buf.eofCheck(offset + 8 + numStrikes * 4)

  for s in 0 ..< numStrikes:
    let strikeOffset =
      offset + buf.readUint32(offset + 8 + s * 4).swap().int
    buf.eofCheck(strikeOffset + 4 + (numGlyphs + 1) * 4)
    var strike = SbixStrike(
      ppem: buf.readUint16(strikeOffset + 0).swap().int,
      offset: strikeOffset
    )
    strike.glyphDataOffsets = newSeq[uint32](numGlyphs + 1)
    for j in 0 .. numGlyphs:
      strike.glyphDataOffsets[j] = buf.readUint32(strikeOffset + 4 + j * 4).swap()
    result.strikes.add(strike)

proc glyphIdOf(cmap: CmapTable, rune: Rune): int =
  ## The glyph the font maps `rune` to, -1 for none.
  let r = rune.int32
  var
    lo = 0
    hi = cmap.runes.high
  while lo <= hi:
    let mid = (lo + hi) div 2
    let at = cmap.runes[mid]
    if at < r: lo = mid + 1
    elif at > r: hi = mid - 1
    else: return cmap.glyphIds[mid].int
  -1

iterator mappings*(cmap: CmapTable): (Rune, uint16) =
  ## Every code point the font maps and its glyph, ascending.
  for i in 0 ..< cmap.runes.len:
    yield (Rune(cmap.runes[i]), cmap.glyphIds[i])

proc getGlyphId(opentype: OpenType, rune: Rune): uint16 =
  max(opentype.cmap.glyphIdOf(rune), 0).uint16

proc hasGlyph*(opentype: OpenType, rune: Rune): bool =
  opentype.cmap.glyphIdOf(rune) >= 0

proc parseGlyfGlyph(
  opentype: OpenType, glyphId: uint16, recursionDepth = 0
): Path {.raises: [PixieError], gcsafe.}

proc parseGlyphPath*(
  buf: string, offset, numberOfContours: int
): Path =
  ## A simple TrueType glyph's outline, its contours starting at `offset`
  ## (past the glyph header), in font units, y up.
  if numberOfContours < 0:
    failPixie("Glyph numberOfContours must be >= 0")

  result = newPath()

  if numberOfContours == 0:
    return

  var i = offset

  buf.eofCheck(i + 2 * numberOfContours + 2)

  let endPtsOfContours = buf.readUint16Seq(i, numberOfContours)
  i += 2 * numberOfContours

  let instructionLength = buf.readUint16(i + 0).swap().int
  i += 2

  buf.eofCheck(i + instructionLength)

  # let instructions = buf.readUint8Seq(i, instructionLength)
  i += instructionLength

  let
    numPoints = endPtsOfContours[^1].int + 1
    flags = block:
      var
        flags: seq[uint8]
        point = 0
      while point < numPoints:
        buf.eofCheck(i + 1)
        let flag = buf.readUint8(i)
        flags.add(flag)
        i += 1
        point += 1

        if (flag and 0b1000) != 0: # REPEAT_FLAG
          buf.eofCheck(i + 1)
          let repeatCount = buf.readUint8(i).int
          i += 1
          for j in 0 ..< repeatCount:
            flags.add(flag)
            point += 1
      flags

  type TtfCoordinate = object
    x*: float32
    y*: float32
    isOnCurve*: bool

  var points = newSeq[TtfCoordinate](numPoints)

  var prevX = 0
  for point, flag in flags:
    var x: int
    if (flag and 0b10) != 0:
      buf.eofCheck(i + 1)
      x = buf.readUint8(i).int
      i += 1
      if (flag and 0b10000) == 0:
        x = -x
    else:
      if (flag and 0b10000) != 0:
        x = 0
      else:
        buf.eofCheck(i + 2)
        x = buf.readInt16(i).swap().int
        i += 2
    prevX += x
    if point >= points.len:
      failUnsupported("point out of bounds")
    points[point].x = prevX.float32
    points[point].isOnCurve = (flag and 1) != 0

  var prevY = 0
  for point, flag in flags:
    var y: int
    if (flag and 0b100) != 0:
      buf.eofCheck(i + 1)
      y = buf.readUint8(i).int
      i += 1
      if (flag and 0b100000) == 0:
        y = -y
    else:
      if (flag and 0b100000) != 0:
        y = 0
      else:
        buf.eofCheck(i + 2)
        y = buf.readInt16(i).swap().int
        i += 2
    prevY += y
    points[point].y = prevY.float32

  # The contours are cut by the end points as the file gives them, and a
  # release reads them with the checks off: each must end inside the points
  # and after the one before (a contour of no points, ending where the one
  # before did, is skipped). Anything else is a broken glyph, refused.
  var
    contours: seq[seq[TtfCoordinate]]
    startIdx = 0
  for endIdx in endPtsOfContours:
    let last = endIdx.int
    if last >= numPoints or last < startIdx - 1:
      failPixie("Glyph contour end points out of order")
    if last >= startIdx:
      contours.add(points[startIdx .. last])
    startIdx = last + 1

  for contour in contours:
    var prev, curr, next: TtfCoordinate
    curr = contour[^1]
    next = contour[0]

    if curr.isOnCurve:
      result.moveTo(curr.x, curr.y)
    else:
      if next.isOnCurve:
        result.moveTo(next.x, next.y)
      else:
        result.moveTo((curr.x + next.x) / 2, (curr.y + next.y) / 2)

    for point in 0 ..< contour.len:
      prev = curr
      curr = next
      next = contour[(point + 1) mod contour.len]

      if curr.isOnCurve:
        result.lineTo(curr.x, curr.y)
      else:
        var next2 = next
        if not next.isOnCurve:
          next2 = TtfCoordinate(
            x: (curr.x + next.x) / 2,
            y: (curr.y + next.y) / 2
          )

        result.quadraticCurveTo(curr.x, curr.y, next2.x, next2.y)

    result.closePath()

type GlyfComponentReader = proc (
  source: pointer, glyphId: uint16, recursionDepth: int
): Path {.nimcall, raises: [PixieError], gcsafe.}
  ## How parseCompositeGlyphWith reads a component: the font kind's
  ## `parseGlyfGlyph`, `source` its font.

var glyphComponents {.threadvar.}: int ## read so far for the glyph asked for

proc parseCompositeGlyphWith(
  source: pointer, read: GlyfComponentReader, buf: string, offset, recursionDepth: int
): Path {.raises: [PixieError].} =
  ## A composite TrueType glyph's outline: its components (each read through
  ## `read`, from the font that holds them) placed by their transforms. `buf`
  ## holds the composite's record, its components' list from `offset` on.
  ## Not generic: one copy for every font kind.
  result = newPath()
  if recursionDepth == 0:
    glyphComponents = 0

  var
    i = offset
    moreComponents = true
  while moreComponents:
    buf.eofCheck(i + 4)
    inc glyphComponents
    if glyphComponents > maxCompositeGlyphComponents:
      failPixie("Invalid composite glyph, too many components")

    let flags = buf.readUint16(i + 0).swap()

    i += 2

    type TtfComponent = object
      glyphId: uint16
      xScale: float32
      scale01: float32
      scale10: float32
      yScale: float32
      dx: float32
      dy: float32
      matchedPoints: array[2, int]

    var component = TtfComponent()
    component.glyphId = buf.readUint16(i + 0).swap()
    component.xScale = 1
    component.yScale = 1

    i += 2

    if (flags and 1) != 0: # The arguments are uint16
      buf.eofCheck(i + 4)
      if (flags and 0b10) != 0: # The arguments are offets
        component.dx = buf.readInt16(i + 0).swap().float32
        component.dy = buf.readInt16(i + 2).swap().float32
      else: # The arguments are matched points
        component.matchedPoints = [
          buf.readUint16(i + 0).swap().int,
          buf.readUint16(i + 2).swap().int
        ]
      i += 4
    else: # The arguments are uint8
      buf.eofCheck(i + 2)
      if (flags and 0b10) != 0: # Arguments are offsets
        component.dx = buf.readInt8(i + 0).float32
        component.dy = buf.readInt8(i + 1).float32
      else: # The arguments are matched points
        component.matchedPoints = [
          buf.readInt8(i + 0).int,
          buf.readInt8(i + 1).int
        ]
      i += 2

    # TODO: ROUND_XY_TO_GRID

    if (flags and 0b1000) != 0: # WE_HAVE_A_SCALE
      buf.eofCheck(i + 2)
      component.xScale = buf.readFixed16(i + 0)
      component.yScale = component.xScale
      i += 2
    elif (flags and 0b1000000) != 0: # WE_HAVE_AN_X_AND_Y_SCALE
      buf.eofCheck(i + 4)
      component.xScale = buf.readFixed16(i + 0)
      component.yScale = buf.readFixed16(i + 2)
      i += 4
    elif (flags and 0b10000000) != 0: # WE_HAVE_A_TWO_BY_TWO
      buf.eofCheck(i + 8)
      component.xScale = buf.readFixed16(i + 0)
      component.scale10 = buf.readFixed16(i + 2)
      component.scale01 = buf.readFixed16(i + 4)
      component.yScale = buf.readFixed16(i + 6)
      i += 8

    # if (flags and 0b100000000) != 0: # WE_HAVE_INSTRUCTIONS
    #   discard
    # elif (flags and 0b1000000000) != 0: # USE_MY_METRICS
    #   discard
    # elif (flags and 0b10000000000) != 0: # OVERLAP_COMPOUND
    #   discard
    # elif (flags and 0b100000000000) != 0: # SCALED_COMPONENT_OFFSET
    #   discard
    # elif (flags and 0b1000000000000) != 0: # UNSCALED_COMPONENT_OFFSET
    #   discard

    var subPath = read(source, component.glyphId, recursionDepth + 1)
    subPath.transform(mat3(
      component.xScale, component.scale10, 0.0,
      component.scale01, component.yScale, 0.0,
      component.dx, component.dy, 1.0
    ))

    result.addPath(subPath)

    moreComponents = (flags and 0b100000) != 0

proc parseCompositeGlyph*[T: ref](
  source: T, buf: string, offset, recursionDepth: int
): Path {.raises: [PixieError].} =
  ## A composite glyph of `source`, whose `parseGlyfGlyph` reads its
  ## components (see parseCompositeGlyphWith).
  mixin parseGlyfGlyph
  proc read(font: pointer, glyphId: uint16, depth: int): Path {.
      nimcall, raises: [PixieError], gcsafe.} =
    cast[T](font).parseGlyfGlyph(glyphId, depth)
  parseCompositeGlyphWith(cast[pointer](source), read, buf, offset, recursionDepth)

proc parseGlyfGlyph(
  opentype: OpenType, glyphId: uint16, recursionDepth: int
): Path =
  if recursionDepth > maxCompositeGlyphRecursion:
    failPixie("Invalid composite glyph recursion")

  if glyphId.int >= opentype.glyf.offsets.len:
    failPixie("Invalid glyph ID " & $glyphId)

  let glyphOffset = opentype.glyf.offsets[glyphId]

  if glyphId.int + 1 < opentype.glyf.offsets.len and
    glyphOffset == opentype.glyf.offsets[glyphId + 1]:
    # Empty glyph
    return Path()

  var i = glyphOffset.int - opentype.bufBase
  opentype.buf.eofCheck(i + 10)

  let
    numberOfContours = opentype.buf.readInt16(i + 0).swap().int

  i += 10

  if numberOfContours < 0:
    opentype.parseCompositeGlyph(opentype.buf, i, recursionDepth)
  else:
    parseGlyphPath(opentype.buf, i, numberOfContours)

proc parseCffGlyph(opentype: OpenType, glyphId: uint16): Path =
  let cff = opentype.cff
  if glyphId.int >= cff.charIndex.len:
    failPixie("Invalid CFF font: no charstring for the glyph")
  let (a, b) = cff.charIndex[glyphId]
  if a < 0 or a > b or b > opentype.buf.len:
    failPixie("Invalid CFF font: charstring outside the font")
  let charstring = opentype.buf[a ..< b]
  return cff.parseCFFCharstring(charstring, glyphId.int)

proc parseGlyphById(opentype: OpenType, glyphId: uint16): Path =
  if opentype.glyf != nil:
    opentype.parseGlyfGlyph(glyphId)
  elif opentype.cff != nil:
    opentype.parseCffGlyph(glyphId)
  elif opentype.cblc != nil or opentype.sbix != nil:
    # Bitmap-only fonts have no glyph outlines.
    newPath()
  else:
    failPixie("Invalid glyph storage")

proc parseGlyph(opentype: OpenType, rune: Rune): Path {.inline.} =
  opentype.parseGlyphById(opentype.getGlyphId(rune))

proc getGlyphPath*(
  opentype: OpenType, rune: Rune
): Path {.raises: [PixieError].} =
  ## The rune's outline in font units, y down: read from the font every time,
  ## and the caller's to keep or change. It was kept per rune for good, a KB
  ## or so a glyph and every glyph a frame ever drew; a text drawn again is
  ## drawn from the glyph cache (paths.nim), which keeps coverage, not
  ## outlines, and reading a glyph is a microsecond.
  result = opentype.parseGlyph(rune)
  result.transform(scale(vec2(1, -1)))

proc glyphBox*(opentype: OpenType, rune: Rune, box: var Rect): bool {.raises: [].} =
  ## The rune's bounding box as its glyf header states it, in font units, y
  ## down like getGlyphPath: what a glyph path's bounds are made of without
  ## reading its outline. False where there is none to read (a CFF or bitmap
  ## font: outline it); true with an empty box for a glyph with no outline.
  box = rect(0, 0, 0, 0)
  if opentype.glyf == nil or opentype.cff != nil:
    return false
  let glyphId = opentype.getGlyphId(rune).int
  if glyphId >= opentype.glyf.offsets.len:
    return false
  let glyphOffset = opentype.glyf.offsets[glyphId]
  if glyphId + 1 < opentype.glyf.offsets.len and
      glyphOffset == opentype.glyf.offsets[glyphId + 1]:
    return true
  let i = glyphOffset.int - opentype.bufBase
  if i < 0 or i + 10 > opentype.buf.len:
    return false
  let
    xMin = opentype.buf.readInt16(i + 2).swap().float32
    yMin = opentype.buf.readInt16(i + 4).swap().float32
    xMax = opentype.buf.readInt16(i + 6).swap().float32
    yMax = opentype.buf.readInt16(i + 8).swap().float32
  if xMax < xMin or yMax < yMin:
    return false
  box = rect(xMin, -yMax, xMax - xMin, yMax - yMin)
  true

proc getColorGlyphLayers*(
  opentype: OpenType, rune: Rune
): seq[ColorGlyphLayer] {.raises: [PixieError].} =
  ## The COLR color layers for the rune, or an empty seq if the rune has no
  ## layered color glyph. Layer paths are in font units, y-flipped like
  ## getGlyphPath.
  if opentype.colr == nil or opentype.cpal == nil or
    opentype.cpal.palettes.len == 0:
    return
  if rune in opentype.colorGlyphLayers:
    return opentype.colorGlyphLayers.getOrDefault(rune, @[])

  let glyphId = opentype.getGlyphId(rune)
  if glyphId in opentype.colr.baseGlyphs:
    let palette = opentype.cpal.palettes[0]
    for colrLayer in opentype.colr.baseGlyphs.getOrDefault(glyphId, @[]):
      var layer = ColorGlyphLayer()
      if colrLayer.paletteIndex == 0xFFFF:
        layer.useTextColor = true
      elif colrLayer.paletteIndex.int < palette.len:
        layer.color = palette[colrLayer.paletteIndex.int]
      else:
        continue
      layer.path = opentype.parseGlyphById(colrLayer.glyphId)
      layer.path.transform(scale(vec2(1, -1)))
      result.add(layer)

  opentype.colorGlyphLayers[rune] = result

proc sbixGlyph(
  opentype: OpenType,
  strike: SbixStrike,
  glyphId: uint16,
  bitmap: var BitmapGlyph,
  recursionDepth = 0
): bool =
  ## Reads a glyph record from an sbix strike, following "dupe" records.
  if glyphId.int + 1 >= strike.glyphDataOffsets.len:
    return false
  let
    o1 = strike.glyphDataOffsets[glyphId].int
    o2 = strike.glyphDataOffsets[glyphId + 1].int
  if o2 - o1 <= 8: # No glyph data, header alone is 8 bytes
    return false

  let dataOffset = strike.offset + o1
  opentype.buf.eofCheck(strike.offset + o2)

  let graphicType = opentype.buf.readStr(dataOffset + 4, 4)
  if graphicType == "dupe":
    if recursionDepth > 4 or o2 - o1 < 10:
      return false
    let dupeGlyphId = opentype.buf.readUint16(dataOffset + 8).swap()
    return opentype.sbixGlyph(strike, dupeGlyphId, bitmap, recursionDepth + 1)
  if graphicType != "png ":
    return false

  bitmap.png = opentype.buf[dataOffset + 8 ..< strike.offset + o2]
  bitmap.ppem = strike.ppem.float32
  bitmap.xOffset = opentype.buf.readInt16(dataOffset + 0).swap().float32
  bitmap.yOffset = opentype.buf.readInt16(dataOffset + 2).swap().float32
  bitmap.yOffsetIsBottom = true
  true

proc getBitmapGlyph*(
  opentype: OpenType, rune: Rune, sizePx: float32, bitmap: var BitmapGlyph
): bool {.raises: [PixieError].} =
  ## Looks up an embedded color bitmap (PNG) glyph for the rune, picking the
  ## best strike for the target pixel size. Returns false if the rune has no
  ## bitmap glyph.
  if not opentype.hasGlyph(rune):
    return false
  let glyphId = opentype.getGlyphId(rune)

  if opentype.cblc != nil:
    # Pick the smallest strike >= sizePx, otherwise the largest one.
    var best = -1
    for i, strike in opentype.cblc.strikes:
      if glyphId notin strike.glyphs:
        continue
      if best == -1:
        best = i
        continue
      let bestPpem = opentype.cblc.strikes[best].ppem
      if bestPpem.float32 < sizePx:
        if strike.ppem > bestPpem:
          best = i
      elif strike.ppem.float32 >= sizePx and strike.ppem < bestPpem:
        best = i
    if best >= 0:
      let
        strike = opentype.cblc.strikes[best]
        record = strike.glyphs.getOrDefault(glyphId, BitmapGlyphRecord())
      var
        pngOffset: int
        pngLen: int
      case record.imageFormat:
      of 17: # Small glyph metrics, then PNG data
        opentype.buf.eofCheck(record.dataOffset + 9)
        bitmap.xOffset = opentype.buf.readInt8(record.dataOffset + 2).float32
        bitmap.yOffset = opentype.buf.readInt8(record.dataOffset + 3).float32
        pngLen = opentype.buf.readUint32(record.dataOffset + 5).swap().int
        pngOffset = record.dataOffset + 9
      of 18: # Big glyph metrics, then PNG data
        opentype.buf.eofCheck(record.dataOffset + 12)
        bitmap.xOffset = opentype.buf.readInt8(record.dataOffset + 2).float32
        bitmap.yOffset = opentype.buf.readInt8(record.dataOffset + 3).float32
        pngLen = opentype.buf.readUint32(record.dataOffset + 8).swap().int
        pngOffset = record.dataOffset + 12
      of 19: # Metrics in the CBLC index subtable, only PNG data here
        if not record.hasBigMetrics:
          return false
        opentype.buf.eofCheck(record.dataOffset + 4)
        bitmap.xOffset = record.bearingX.float32
        bitmap.yOffset = record.bearingY.float32
        pngLen = opentype.buf.readUint32(record.dataOffset + 0).swap().int
        pngOffset = record.dataOffset + 4
      else:
        return false
      opentype.buf.eofCheck(pngOffset + pngLen)
      bitmap.png = opentype.buf[pngOffset ..< pngOffset + pngLen]
      bitmap.ppem = strike.ppem.float32
      bitmap.yOffsetIsBottom = false
      return true

  if opentype.sbix != nil:
    var best = -1
    for i, strike in opentype.sbix.strikes:
      var candidate: BitmapGlyph
      if not opentype.sbixGlyph(strike, glyphId, candidate):
        continue
      if best == -1:
        best = i
        continue
      let bestPpem = opentype.sbix.strikes[best].ppem
      if bestPpem.float32 < sizePx:
        if strike.ppem > bestPpem:
          best = i
      elif strike.ppem.float32 >= sizePx and strike.ppem < bestPpem:
        best = i
    if best >= 0:
      return opentype.sbixGlyph(opentype.sbix.strikes[best], glyphId, bitmap)

  false

proc hasColorGlyph*(opentype: OpenType, rune: Rune): bool {.raises: [].} =
  ## Returns true if the rune has a color (emoji) glyph.
  if not opentype.hasGlyph(rune):
    return false
  let glyphId = opentype.getGlyphId(rune)

  if opentype.colr != nil and opentype.cpal != nil and
    opentype.cpal.palettes.len > 0 and glyphId in opentype.colr.baseGlyphs:
    return true

  if opentype.cblc != nil:
    for strike in opentype.cblc.strikes:
      if glyphId in strike.glyphs:
        return true

  if opentype.sbix != nil:
    for strike in opentype.sbix.strikes:
      if glyphId.int + 1 < strike.glyphDataOffsets.len:
        let
          o1 = strike.glyphDataOffsets[glyphId].int
          o2 = strike.glyphDataOffsets[glyphId + 1].int
        if o2 - o1 > 8:
          return true

  false

proc getLeftSideBearing*(opentype: OpenType, rune: Rune): float32 {.raises: [].} =
  let glyphId = opentype.getGlyphId(rune).int
  if glyphId < opentype.hmtx.hMetrics.len:
    result = opentype.hmtx.hMetrics[glyphId].leftSideBearing.float32
  else:
    let index = glyphId - opentype.hmtx.hMetrics.len
    if index > 0 and index < opentype.hmtx.leftSideBearings.len:
      result = opentype.hmtx.leftSideBearings[index].float32

proc getAdvance*(opentype: OpenType, rune: Rune): float32 {.raises: [].} =
  let glyphId = opentype.getGlyphId(rune).int
  if glyphId < opentype.hmtx.hMetrics.len:
    result = opentype.hmtx.hMetrics[glyphId].advanceWidth.float32
  else:
    result = opentype.hmtx.hMetrics[^1].advanceWidth.float32

proc getKerningAdjustment*(
  opentype: OpenType, left, right: Rune
): float32 {.raises: [].} =
  let
    leftGlyph = opentype.cmap.glyphIdOf(left)
    rightGlyph = opentype.cmap.glyphIdOf(right)
  if leftGlyph < 0 or rightGlyph < 0:
    return

  let
    leftGlyphId = leftGlyph.uint16
    rightGlyphId = rightGlyph.uint16
    glyphPair = (leftGlyphId, rightGlyphId)

  if opentype.gpos != nil:
    for pairPos in opentype.gpos.lookupList.pairPosTables:
      if not pairPos.coverage.covers(leftGlyphId):
        continue

      var value: int16
      case pairPos.posFormat:
        of 1:
          if pairPos.adjustment(pairKey(leftGlyphId, rightGlyphId), value):
            result = value.float32
            break
        of 2:
          let
            leftClass = pairPos.classDef1.classOf(leftGlyphId)
            rightClass = pairPos.classDef2.classOf(rightGlyphId)
          if pairPos.adjustment(pairKey(leftClass, rightClass), value):
            result = value.float32
            break
        else:
          discard

  elif opentype.kern != nil:
    result = opentype.kern.kerningPairs.getOrDefault(glyphPair, 0)

proc isCCW*(opentype: OpenType): bool {.inline.} =
  ## Returns the expected winding order of a font.
  ## Gyph - false - clockwise
  ## CFF - true - counterclockwise
  opentype.cff == nil

proc fullName*(opentype: OpenType): string =
  ## Returns full name of the font if available.
  if opentype.cff != nil:
    return opentype.cff.topDict.fullName
  for record in opentype.name.nameRecords:
    if record.nameID == 6 and record.languageID == 1033:
      return record.text

proc keepBuf(opentype: OpenType, buf: string) =
  ## A glyf font reads only its glyf table after the parse, so that is all
  ## of the file it keeps; every other font keeps the whole file.
  if opentype.glyf == nil or opentype.cff != nil or opentype.cblc != nil or
      opentype.sbix != nil:
    opentype.buf = buf
    return
  let
    record = opentype.tableRecords["glyf"]
    first = record.offset.int
    last = min(first + record.length.int, buf.len)
  if last < first:
    opentype.buf = buf
    return
  for offset in opentype.glyf.offsets:
    if offset.int < first or offset.int > last:
      opentype.buf = buf # A glyph outside its table: keep what it reads.
      return
  opentype.buf = buf[first ..< last]
  opentype.bufBase = first

proc parseOpenType*(buf: string, startLoc = 0): OpenType {.raises: [PixieError].} =
  result = OpenType()

  var i: int = startLoc

  buf.eofCheck(i + 12)

  result.version = buf.readUint32(i + 0).swap()
  result.numTables = buf.readUint16(i + 4).swap()
  result.searchRange = buf.readUint16(i + 6).swap()
  result.entrySelector = buf.readUint16(i + 8).swap()
  result.rangeShift = buf.readUint16(i + 10).swap()

  i += 12

  buf.eofCheck(i + result.numTables.int * 16)

  for j in 0 ..< result.numTables.int:
    var tableRecord: TableRecord
    tableRecord.tag = buf.readStr(i + 0, 4)
    tableRecord.checksum = buf.readUint32(i + 4).swap()
    tableRecord.offset = buf.readUint32(i + 8).swap()
    tableRecord.length = buf.readUint32(i + 12).swap()
    result.tableRecords[tableRecord.tag] = tableRecord
    i += 16

  try:
    result.cmap = parseCmapTable(buf, result.tableRecords["cmap"].offset.int)
    result.head = parseHeadTable(buf, result.tableRecords["head"].offset.int)
    result.hhea = parseHheaTable(buf, result.tableRecords["hhea"].offset.int)
    result.maxp = parseMaxpTable(buf, result.tableRecords["maxp"].offset.int)
    result.hmtx = parseHmtxTable(
      buf, result.tableRecords["hmtx"].offset.int, result.hhea, result.maxp
    )
    result.name = parseNameTable(buf, result.tableRecords["name"].offset.int)
    result.os2 = parseOS2Table(buf, result.tableRecords["OS/2"].offset.int)

    if "COLR" in result.tableRecords and "CPAL" in result.tableRecords:
      result.colr = parseColrTable(buf, result.tableRecords["COLR"].offset.int)
      result.cpal = parseCpalTable(buf, result.tableRecords["CPAL"].offset.int)

    if "CBLC" in result.tableRecords and "CBDT" in result.tableRecords:
      result.cblc = parseCblcTable(
        buf,
        result.tableRecords["CBLC"].offset.int,
        result.tableRecords["CBDT"].offset.int
      )

    if "sbix" in result.tableRecords:
      result.sbix = parseSbixTable(
        buf, result.tableRecords["sbix"].offset.int, result.maxp.numGlyphs.int
      )

    if "loca" in result.tableRecords and "glyf" in result.tableRecords:
      result.loca = parseLocaTable(
        buf, result.tableRecords["loca"].offset.int, result.head, result.maxp
      )
      result.glyf =
        parseGlyfTable(buf, result.tableRecords["glyf"].offset.int, result.loca)
    elif "CFF " in result.tableRecords:
      result.cff = parseCFFTable(buf, result.tableRecords["CFF "].offset.int, result.maxp)

    elif result.cblc == nil and result.sbix == nil:
      # Bitmap-only color fonts (e.g. Noto Color Emoji) have no outlines.
      failUnsupported("glyph outlines")

    if "kern" in result.tableRecords:
      result.kern = parseKernTable(buf, result.tableRecords["kern"].offset.int)

    if "GPOS" in result.tableRecords:
      result.gpos = parseGposTable(buf, result.tableRecords["GPOS"].offset.int)

    result.post = parsePostTable(buf, result.tableRecords["post"].offset.int)
    result.keepBuf(buf)
  except KeyError as e:
    failPixie("Missing required font table: " & e.msg)

proc parseOpenTypeCollection*(buf: string): seq[OpenType] {.raises: [PixieError].} =
  ## Reads a true/open type collection and returns seq of OpenType files.
  var i: int
  buf.eofCheck(i + 12)

  let tag = buf[0 ..< 4]
  if tag != "ttcf":
    failUnsupported("invalid ttc file")

  let
    majorVersion = buf.readUint16(i + 4).swap()
    minorVersion = buf.readUint16(i + 6).swap()
    numFonts = buf.readUint32(i + 8).swap()

  if majorVersion notin {1'u16, 2} and minorVersion != 0:
    failUnsupported("ttc version")

  var tableDirectoryOffsets: seq[uint32]
  i += 12
  for n in 0 ..< numFonts:
    buf.eofCheck(i + 4)
    tableDirectoryOffsets.add(buf.readUint32(i).swap())
    i += 4

  for dir in tableDirectoryOffsets:
    result.add(parseOpenType(buf, dir.int))

when defined(release):
  {.pop.}
