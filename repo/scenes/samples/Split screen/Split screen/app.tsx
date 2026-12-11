// Four scenes of the frame in a grid of two by two, each drawn in its cell
// and on its own interval. The scene's text goes to the cell top right.

const GAP = 10

export function get(app: FrameOSApp, context: FrameOSContext) {
  // On a round panel the margin is a share of the glass: the grid fills the
  // circle's square, each cell's outer corner the glass's.
  const side = Math.min(context.imageWidth || 0, context.imageHeight || context.imageWidth || 0)
  const margin = context.round === true && side > 0 ? Math.round(side * 0.04) : 10
  return (
    <div className={`w-full h-full flex flex-col gap-[${GAP}px] p-[${margin}px]`}>
      <div className={`flex-1 flex gap-[${GAP}px]`}>
        <Scene id="2521d06a-5eee-46fd-a41c-05a31a3e5f78" />
        <Scene id="61d75907-f1d7-43da-9bf3-b59027c8262a" text={String(app.state.text ?? '')} />
      </div>
      <div className={`flex-1 flex gap-[${GAP}px]`}>
        <Scene id="f7ab833a-ac42-4d28-a978-2333612ba5f6" text="^(64,#FFFF00)bananas" />
        <Scene id="d7476571-7cd0-4da3-a398-462b95fe9e91" />
      </div>
    </div>
  )
}
