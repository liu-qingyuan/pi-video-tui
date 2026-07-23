# Pi Video TUI

This context describes how an inline video shares a Pi terminal viewport with conversation output and user input while media geometry remains aspect-correct.

## Language

**Layout-available rows**:
Terminal rows that may be offered to video after Pi's persistent interface and the existing editor-height estimate have been accounted for.
_Avoid_: Terminal height, free screen rows

**Video height percentage**:
A user-selected percentage that caps the video's maximum render box relative to layout-available rows; it is not a guaranteed displayed media height.
_Avoid_: Video size percentage, terminal height percentage
