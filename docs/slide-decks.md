# Slide decks: tune the content and apply a theme

The report page's **Generate deck** button turns a report version into an
editable PowerPoint deck. This guide shows how to change what the deck says,
how much text a slide may hold, and how the deck looks.

For how deck generation works inside the platform, see the
[technical guide](technical-guide.md#slide-decks) and decision D-39 in the
[decision log](decisions.md).

## How a deck is made

1. The `deck_generator` agent reads one report version and writes a
   plain-text **outline**: one block per slide, each with a layout name and
   its content.
2. The platform **checks the outline** against fixed content limits. If a
   slide breaks a limit, the agent gets the list of problems and one chance
   to fix them.
3. Code **renders** the outline into a `.pptx`, using the theme for fonts,
   colours and the logo.

So there are three things you can change, each in one place:

| To change | Edit | Takes effect |
|---|---|---|
| The storyline, tone and audience | The `deck_generator` prompt in `workload.yaml`, or **Settings → Agent prompts** in the web app | Next deploy, or immediately from Settings |
| The font, colours and logo | A theme file, passed with `-c deckThemeFile=` | Next deploy |
| How much text a slide may hold | `DECK_LIMITS` in `packages/plan-schema/src/deck.ts` | Next deploy (code change) |

A deck already generated never changes. To see a change, generate a deck for
a report version that has none yet, for example by saving an edit to the
report.

## Change the storyline

The example's storyline is written for senior business leaders. It runs 7–10
slides, in this order:

1. Title: the headline conclusion
2. Executive summary: three bullets
3. Key insights: 2–4 slides, shown as figures or a table
4. Data-driven decision: the recommendation and its evidence
5. The ask: what we need from leadership, with owner and timing
6. Gaps: what we don't know and how it limits confidence
7. Sources: an appendix

To change it, edit the `instructions` of the `deck_generator` entry in
`examples/marketing-workflow/workload.yaml` and redeploy. To try a change
without deploying, an admin can edit the `deck_generator` prompt under
**Settings → Agent prompts**. It applies to the next deck. **Restore default**
returns to the deployed prompt.

When you write the prompt:

- **Describe the audience and the order of slides.** Name the layout each
  slide should use (see [Layouts](#layouts)), for example "the ask (ask
  slide)".
- **Don't describe the outline format.** The platform sends the format with
  every request, so the prompt only needs audience, order and style. This is
  also why a prompt override in Settings can't break parsing.
- **Keep the grounding rule.** The prompt must say to use only the report.
  The platform flags figures on slides that are not in the report, but it
  can't catch a claim that has no number in it.
- **Ask for detail in the speaker notes.** That keeps slides short without
  losing information.

### Layouts

The agent can use these layouts. Code draws each one, so they always look
the same.

| Layout | Use it for | What it shows |
|---|---|---|
| `title` | First slide only | Headline, subtitle, date, report version, logo |
| `section` | A divider | One large heading |
| `bullets` | Points with no numbers | Title, optional key message, up to 4 bullets |
| `metrics` | Headline numbers | 2–4 cards, each a figure, a label and a source |
| `table` | A comparison | Up to 5 rows and 4 columns |
| `comparison` | Two sides, such as risks and opportunities | Two columns of up to 3 bullets |
| `decision` | The recommendation | A highlighted recommendation, then up to 3 evidence bullets |
| `ask` | What you need from the audience | Up to 4 numbered cards with owner and timing |
| `sources` | The appendix | Up to 8 references |

## Apply a theme

A theme sets the font, the colours and an optional logo. Type sizes and
layout are not themeable, because they are tied to the content limits that
keep text inside each slide.

### 1. Write a theme file

Start from [`examples/marketing-workflow/deck-theme.example.json`](../examples/marketing-workflow/deck-theme.example.json).
Every field is optional; anything you leave out keeps the default.

```json
{
  "fontFace": "Arial",
  "colors": {
    "primary": "5B0E2D",
    "accent": "B5893B",
    "text": "2B2B2B",
    "muted": "6E6259",
    "light": "F6F1EC",
    "white": "FFFFFF",
    "rule": "E2D8CF"
  },
  "logo": { "file": "logo.png", "width": 1.6, "height": 0.5 }
}
```

| Field | What it colours | Default |
|---|---|---|
| `primary` | Slide titles, the title slide background, table headers, the ask cards' top bar | `1F3A5F` (navy) |
| `accent` | Key messages, headline figures, accent bars, number badges | `2E86AB` (blue) |
| `text` | Body text | `1F2933` |
| `muted` | Sources, page numbers, owner and timing lines | `5C6B73` |
| `light` | Card and table-stripe backgrounds, and the title slide's subtitle and date | `F2F4F7` |
| `white` | The title slide's headline, table header text, numbers in the ask badges | `FFFFFF` |
| `rule` | The footer line and table borders | `D9DEE3` |

Rules:

- **Colours** are 6-digit hex values without `#`, such as `"5B0E2D"`.
- **Fonts:** use a font that is installed wherever the deck is opened. The
  deck names the font but does not embed it. Calibri (the default) and Arial
  are safe on Windows and macOS and keep their layout in Keynote and
  LibreOffice. A wider font fits fewer words per line, so check the preview.
- **Logo:** a PNG or JPEG under about 70 KB. The path is relative to the
  theme file. `width` and `height` are in inches on a 13.33 × 7.5 in slide;
  keep them in the same proportion as the image. The logo appears top right
  on the title slide.
- **Contrast:** check these pairs stay readable: `white` and `light` text on
  a `primary` background (the title slide), `white` on `primary` (table
  headers), and `primary` and `accent` text on `light` (cards).

### 2. Preview it locally

The preview script renders a deck with your theme. It needs no AWS access
and makes no model call.

```bash
npm run build -w @agentic-platform/plan-schema
npm run build -w @agentic-platform/constructs
npm run preview-deck -w @agentic-platform/constructs -- \
  --theme examples/marketing-workflow/deck-theme.example.json \
  --out /tmp/deck-preview.pptx --png
```

| Option | Meaning | Default |
|---|---|---|
| `--theme <file>` | The theme file to apply. Relative paths are from where you run the command | The default look |
| `--deck <file>` | A deck to render: a real deck's `deck.v<n>.json` from the artifacts bucket, or the sample | `packages/constructs/scripts/sample-deck.json`, which uses every layout |
| `--out <file>` | Where to write the `.pptx` | `./deck-preview.pptx` |
| `--png` | Also write one PNG per slide. Needs LibreOffice (`soffice`) and poppler (`pdftoppm`) | Off |

Open the `.pptx` in PowerPoint for the final check. The PNGs come from
LibreOffice, which may substitute fonts.

### 3. Deploy it

```bash
cd examples/marketing-workflow
npx cdk deploy -c deckThemeFile=deck-theme.example.json   # plus your usual -c flags
```

A theme with a mistake fails `cdk synth` with a message naming the field,
for example `colors.primary: must be a 6-digit hex colour without "#"`.

To go back to the default look, deploy without `-c deckThemeFile`. Each
deploy writes the theme to the table, and a deploy without one writes an
empty theme.

**Your own workload.** Pass the theme to the foundation:

```ts
import { AgenticFoundation, loadDeckThemeFile } from '@agentic-platform/constructs';

new AgenticFoundation(this, 'Workload', {
  // ...
  deckTheme: loadDeckThemeFile('deck-theme.json'),
});
```

**What a theme cannot do.** It can't load a corporate PowerPoint template
(`.potx`) with its slide masters. The renderer, pptxgenjs, draws every slide
in code. Matching the template's colours, font and logo usually gets close
enough. Using the real template would mean switching to a renderer that
opens `.potx` files, such as python-pptx.

## Change how much text a slide holds

The limits are in `DECK_LIMITS` in `packages/plan-schema/src/deck.ts`. The
agent is told them in every request, and the platform enforces them. The
main ones:

| Limit | Value | Applies to |
|---|---|---|
| `minSlides` – `maxSlides` | 6–12 | The whole deck |
| `titleChars` | 90 | Every slide title |
| `bullets`, `bulletChars` | 4 bullets of 100 characters | Bullet slides |
| `tableRows`, `tableColumns`, `cellChars` | 5 rows, 4 columns, 60 characters a cell | Tables |
| `maxMetrics`, `metricLabelChars` | 4 cards, 50-character labels | Metrics slides |
| `decisionChars`, `decisionEvidence` | 140 characters, 3 evidence bullets | The decision slide |
| `asks`, `askChars` | 4 asks of 80 characters | The ask slide |
| `notesChars` | 800 | Speaker notes (longer notes are cut, not rejected) |

The trade-off: **tighter limits mean more repairs.** When a slide breaks a
limit, the agent gets one more turn to fix it, which adds about 20 seconds.
If the fixed outline still breaks a limit, the deck fails and the user sees
the problems. The job logs every repair
(`generate-deck: outline invalid, requesting a repair` in the deck job's log
group), so you can see which limits are hit most often.

Raising a limit is not always safe. The layouts are sized for these limits.
After raising one, preview a deck that hits the new limit and check nothing
runs into the footer.

## Add a layout

A new layout touches four places. Follow `decision` or `ask` as a model.

1. **Schema and parser:** `packages/plan-schema/src/deck.ts`. Add the name
   to `DECK_LAYOUTS`, a schema entry in `DeckSlideSchema`, its limits in
   `DECK_LIMITS`, one line describing it in `deckOutlineFormatSpec()`, its
   parsing in `parseBlock()`, and its text in `slideStrings()` so its figures
   are checked against the report.
2. **Renderer:** `packages/constructs/handlers-src/lib/deck-render.ts`. Add a
   `render<Layout>()` function and a case in `renderSlide()`. Use `theme.`
   for every colour and size.
3. **Prompt:** tell the agent when to use it in `workload.yaml`.
4. **Tests:** parser cases in `packages/plan-schema/test/deck.test.ts`, a
   slide in `packages/constructs/test/fixtures/deck.ts`, and a check in
   `deck-render.test.ts`. Regenerate `scripts/sample-deck.json` so the
   preview shows the new layout.

pptxgenjs rules that matter when you draw a slide:

- **One text run per paragraph.** pptxgenjs writes paragraph properties for
  every run, so a paragraph mixing bold and plain text becomes invalid and
  PowerPoint offers to repair the file. A test checks every slide for this.
- **Build a new options object for each call.** pptxgenjs changes the
  objects you pass it.
- **Use `bullet: true`** for bullets, never a "•" character.
- **Keep every shape on the slide** (13.33 × 7.5 in). Anything off the slide
  is saved but never shown.
- **Don't use shrink-to-fit.** Keep text inside its box with the limits.

## Check your changes

1. Run the tests: `npm test` from the repository root.
2. Preview the sample deck and a real deck with the preview script.
3. Deploy to a test stack, generate a deck from a real report, and open it
   in PowerPoint. It should open without a repair prompt.
4. In the deck job's log group, look for repair messages and for
   `ignoring an invalid deck theme`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The deck failed with "too long to finish in one reply" | The outline hit the agent's output cap. Raise `maxTokens` for `deck_generator` in `workload.yaml`, or tighten the prompt. |
| The deck failed with "still invalid after a repair attempt" | The agent broke the same limit twice. The message names the slide and the limit. Loosen that limit, or say in the prompt what that slide should hold. |
| A prompt override in Settings stopped decks from working | The override probably told the agent to reply in a different format. Clear the override, or keep it to audience and style. |
| The theme didn't apply | Check that you deployed with `-c deckThemeFile`, and that the deck was generated after the deploy. An invalid theme stored in the table is ignored with a log line, and the deck uses the default look. |
| Text is in a different font when the deck is opened | That font is not installed on the machine opening the deck. Use a common font such as Calibri or Arial. |
| Text crowds or runs into the footer | A wider font, or a raised limit. Preview the deck and lower the limit, or switch to a narrower font. |
| "N figures could not be matched to the report" | A slide has a number that does not appear in the report. Check those slides before presenting; the agent may have rounded or calculated a figure. |
