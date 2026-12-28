# PingMeet design contract

Dial: ENERGY 2 / RHYTHM 2 / MOTION 1

**The idea.** The hero is the light outside your window, and the sun is the
countdown. High sun: plenty of time. Sun on the horizon and warm light: go now.
You can read how urgent things are before you read the number.

## Six rules

| Rule | Here it means |
|---|---|
| Visual hierarchy | Minutes to the next meeting is the only 72px thing on screen. Everything else is 20px or less. |
| 8-point grid | Spacing is 8, 16, 24, 32 or 48. 4 is allowed only between a label and its value. |
| Type scale | Four sizes: 72, 20, 14, 12. Hierarchy inside a size comes from weight and colour. |
| Full-bleed hero | The scene runs edge to edge, behind the toolbar. No card around it. |
| Layered glass | One glass panel per screen, on the scene, holding the meeting itself. Nothing else blurs. |
| Ambient light | Sky and sun follow the time left, never decoration. |

## Colour

Taken from the app icon: the clock's navy outline, its blue bells, its amber sparks.

- Ink `#14233a`, paper `#f6f7fa`, muted `#55637a`
- Blue `#1f5fbf` for links and focus
- Amber `#ffb84d` is the one accent. It marks the action to take now (Join, or the
  single primary button of a view) and the sun. Nothing else is amber.
- Red `#b3261e` for destructive actions and errors only
- Dark theme follows the system setting. Both themes ship.

Sky, by minutes left: over 60 daylight blue, 60 to 6 late sun, 5 and under dusk.

## Type

`system-ui`. The popup has to paint the moment it is clicked, so no webfont is
loaded. All numerals are tabular so the countdown does not jitter.

## Shape

Radius 8 for controls, 16 for the glass panel. No pills. Shadow only on the glass
panel, because it is the only thing that floats.

## Motion

The sun glides when time passes. Hover and focus states. Nothing loops, and
`prefers-reduced-motion` turns the glide off.

## Words

Say what happens ("Join meeting", "Quiet for 1 hour"). No emoji, no arrows on
buttons, no em dashes, no exclamation marks. Errors say what failed and what to do.
