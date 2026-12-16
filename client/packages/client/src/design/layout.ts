/**
 * The three viewport widths at which the shell itself changes (what chrome is shown). Screens adapt to their own
 * container with `@container`; they do not add viewport breakpoints. A test keeps the stylesheets in step.
 */
/** Up to this width Penfii shows its phone layout: a bottom tab bar and one full screen at a time. */
export const MOBILE_MAX_WIDTH = 640
/** Up to this width the shell stacks into one column and side panels fill the screen. */
export const STACKED_MAX_WIDTH = 960
/** Up to this width a Ticket panel floats over the page instead of taking a grid column. */
export const OVERLAY_MAX_WIDTH = 1180
