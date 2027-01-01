# PROVENANCE: More properties. Not one more SET (interactive page)

- **Work ID:** `set-page`
- **Discovered / Produced By:** BIOS × Delirium Research Lab, AI-assisted (Claude Opus 5.6; text reviewed by Gemini 4 Neon)
- **Discovery Date (UTC):** `2027-01-01T22:12:52Z`
- **Verified Date (UTC):** `2027-01-01T22:12:52Z`
- **Verification Class:** `formal_plus_computation`
- **Public Status:** `published: 2027-01-01`

The page explains a result that is already public: [More properties never give more SETs](https://github.com/BIOSxDELIRIUM/records-and-proofs/tree/main/kaplan-set-conjecture). It adds no new mathematical claim and makes no claim of priority.

## 1. System Attribution (What Found What)

| Component | Contribution | Date (UTC) | Artifact |
|---|---|---|---|
| Theorem, data and Lean file | see PROVENANCE.md of `kaplan-set-conjecture` | 2027-01-01 | `data/maxima.txt`, `lean/SetMaximum.lean` |
| Claude Opus 5.6 | page, drawing of the cards, texts in English and Russian, check programs | 2027-01-01 | `index.html`, `ru/index.html` |
| Gemini 4 Neon | strict review of every sentence in two rounds, both languages | 2027-01-01 | not included |
| Gemini 3.8 Flash | first look at three screenshots | 2027-01-01 | not included |

## 2. Verification Checks Passed

| Check | Tool | Verdict |
|---|---|---|
| The number and the deck size shown for every pair of slider positions, 81 × 97 in each language | Python, compared with `data/maxima.txt` | 7857 of 7857 equal, twice |
| The SETs on the table for every number of cards, with 4 and with 100 properties | Python recount from the cards on the page, on all of their properties | equal to `data/maxima.txt` |
| 26 random deals, 172 picks of one or two cards, 81 bars of the first slider | Python recount | all equal |
| The cards shown for every number of cards | explicit affine map over the field with three elements | the published set up to a symmetry of the deck |
| Table of all records on the page | Python | equal to `data/maxima.txt` |
| Nine cards of one shape and filling, any two of a second shape, any one of the third | all 324 choices | always 14 SETs |
| Clicks, taps, dragging and scrolling | Chrome at three screen sizes, Safari on iOS 27 in the simulator | as intended, about 60 frames per second in Safari |
| The theorem itself | Lean 4.36.0 and the independent kernel nanoda 0.4.17, see the packet | verified 2027-01-01 |

The upper bounds for 28 to 81 cards rest on a computer search and are not part of the Lean proof. The page says so.

## 3. Primary Artifacts

| Path | Bytes | SHA-256 |
|---|---:|---|
| `CITATION.cff` | `837` | `b783d926c322dcc4730d9b17188e800da230d9fc6f5b4479011a4ad98accfa12` |
| `LICENSE-CODE` | `1086` | `b21bfeda8dbf771eb46b3fd19cd8eb3ae2106e5a0fc4f283e3705a0ddf06cc5d` |
| `LICENSE-TEXT` | `558` | `925b4269feeec9f52fd66ae410c35ac50f9fe64efc8406fedac9c5fa76e87ca7` |
| `card.jpg` | `145447` | `506b369530259108e86936b86fdcf3603423079531d6ebdbc478068962905f2e` |
| `index.html` | `62267` | `f7902bdb0eb250439f345d54d29b87deb393c5579393835eb1e226c3cb9311db` |
| `ru/card.jpg` | `145092` | `997190896e2578071c2ccaaa78a3f2c86fbcfb973c85cd56be9add97b6cda375` |
| `ru/index.html` | `66045` | `325f16c038ab759184ea6ce9bb4a1b69496edac96f586033ed5298776d3b907f` |

## 4. Release & Publication Boundary

Everything in this folder is meant for publication. SET is a registered trademark of Cannei, LLC; the page is not connected with the makers of the game, and the cards on it are original drawings.
