# Cap video height relative to layout-available rows

Status: accepted

`maxHeightPercent` is a 1–100 integer cap applied to layout-available rows, after Pi's persistent interface and the existing editor-height estimate are accounted for. It defaults to 100 to preserve v0.1.0 video sizing behavior, and the final video render box uses the stricter of this responsive cap and the existing absolute `maxRows` cap; native playback still owns the actual aspect-correct surface geometry.

## Considered Options

Using total terminal rows as the denominator was rejected because it counts rows that cannot be assigned to video. Applying the percentage to `maxRows` was rejected because `maxRows` is an independent absolute cap. A lower default was rejected because it would change existing video size without an explicit user choice.

## Consequences

The default preserves previous behavior and therefore does not automatically create conversation space. Users who need visible conversation output during playback should configure a lower percentage, with 50 as the documented starting point. When the configured percentage leaves sufficient conversation space, the cap prevents ordinary tail-only conversation updates from repeatedly repainting video, but it cannot guarantee zero full redraws when arbitrarily long streamed Markdown retroactively reformats lines outside the retained viewport.
