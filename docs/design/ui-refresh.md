# Design: UI audit and refresh

Status: proposal, 2026-12-09. No page has been changed. This document is the audit asked for
in Stage 4 and the direction proposed for Stages 5 and 6. It waits for approval.

## 1. How the audit was made

1. A capture script, `apps/web/e2e-auth/ui-audit.capture.ts`, signs up a synthetic account,
   creates a workspace, two projects and four variables through the UI, and screenshots 46
   pages at 1440 by 900 and at 390 by 844, in the light and the dark theme: 184 images.
2. The images are written to `apps/web/ui-audit/`, which is ignored by Git. To make them
   again, with the end to end stack and a local test database:

   ```bash
   UI_AUDIT=1 pnpm exec playwright test -c playwright.auth.config.ts --project=ui-audit
   UI_AUDIT=1 UI_AUDIT_SCHEME=dark UI_AUDIT_DIR=ui-audit/dark pnpm exec playwright test \
     -c playwright.auth.config.ts --project=ui-audit
   ```

3. The code was measured with searches over `apps/web/src` (210 component files), and the
   color tokens were checked for WCAG contrast by converting them from OKLCH.
4. Synthetic data only. Every value shown is a made up string that opens nothing.

Not covered: pages that need data the script does not create (a change request, a rotation,
an alert, a machine identity, a snapshot). They were read in code, not seen.

## 2. What already exists

Stage 5 as written assumes more is missing than is. This is already in place and works:

| Asked for in Stage 5 or 6                                                                | State today                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Light, dark and system themes with CSS variable tokens and `next-themes`, class strategy | Done. `globals.css` defines 151 custom properties for both themes; `ThemeProvider` uses `attribute="class"`, `defaultTheme="system"`, `enableSystem`                                                       |
| Default to system, toggle in the header and in user settings, persisted                  | Done. A header button and an Appearance card in account settings; `next-themes` stores the choice                                                                                                          |
| No flash of the wrong theme                                                              | Done by `next-themes`, which sets the class before hydration. Not covered by a test                                                                                                                        |
| Status colors as tokens for both themes                                                  | Partly. `--status-success`, `-warning`, `-danger`, `-info`, `-neutral`, each with a subtle and a border variant, exist in both themes. Protected, severity, lifecycle and drift have no names of their own |
| Sticky table header, density                                                             | Partly. `DataTable` has both. Eleven other tables do not use it                                                                                                                                            |
| Reveal with 30 second auto hide and step up                                              | Done. `REVEAL_DURATION_MS = 30_000`                                                                                                                                                                        |
| Breadcrumbs, environment switcher                                                        | Done. Breadcrumbs on most pages; a switcher on the environment page                                                                                                                                        |
| Empty and error state components                                                         | Done as components (`EmptyState` in 46 files, `ErrorState` in 27). Not used everywhere                                                                                                                     |
| A component gallery                                                                      | Done, at `/design-system`                                                                                                                                                                                  |

So Stage 5 is mostly a matter of closing gaps and adding the checks that keep it closed.

## 3. Findings

### 3.1 Color

1. **79 hardcoded palette classes**, in 6 files. 70 are in `features/projects/visual.tsx`: the
   swatches a person picks for a project or environment. The other 9 are a favourite star
   (`text-amber-500`, 3 places), a switch thumb (`bg-white`), a swatch check mark
   (`text-white`) and one dot (`bg-slate-500`).
2. **2 literal colors** (hex or rgb) in components.
3. **No rule stops new ones.** Nothing in ESLint or the tests looks at class names.
4. **Contrast, text.** Every text pair passes AA except one: destructive button text in the
   dark theme is 4.14 to 1, and AA needs 4.5.
5. **Contrast, controls.** Input borders are 1.53 to 1 against their surface in the light
   theme and 1.59 in the dark one. WCAG 1.4.11 asks 3 to 1 for the boundary of a control.
   In the dark screenshots empty text fields are hard to find.
6. **Meaning lives in components.** Which token a severity, a lifecycle status, a drift
   result or a protected environment uses is decided in each component, so the same meaning
   can end up with two looks.

### 3.2 Type

| Class                  | Uses |
| ---------------------- | ---- |
| `text-sm` (14 px)      | 410  |
| `text-xs` (12 px)      | 318  |
| `text-base` and larger | 45   |

1. 12 px text carries real content: descriptions, table cells, metadata, form hints. That is
   small for sustained reading, and it is where most of the muted color is too.
2. Page titles, section titles and card titles are close in size, so pages read flat. The
   strongest element on many pages is a black button.
3. Monospace is used well for names and ids and should stay.

### 3.3 Spacing and shape

1. Gaps cluster on `gap-2`, `gap-3` and `gap-4`, with 12 distinct gap values in use. Vertical
   rhythm between a page header, filters and content differs from page to page.
2. Five corner radii are in use (`rounded-sm`, `rounded`, `rounded-md`, `rounded-lg`,
   `rounded-xl`), without a rule for which goes where.
3. Every section is a bordered card. A page with four sections is four boxes inside a box,
   and nothing stands out.

### 3.4 Tables

1. **Two implementations.** 12 files use `DataTable`; 11 write a `<table>` by hand:
   comparison, drift, import, project browser, lifecycle, monitoring, integration dashboard
   and jobs, machine detail, rotation details.
2. Only `DataTable` has the sticky header and follows the density setting.
3. Row actions differ: a menu on variables, text buttons on members, an "Edit" button on
   detection rules.
4. On a phone, tables are cut off or push the page wider than the screen (3.8).

### 3.5 Forms

1. Selects are the browser's own. They do not match text inputs in height or border, and the
   date fields on the job history page show the browser's `dd/mm/yyyy`.
2. Filter bars are built three ways: labels above with an "Apply filters" button (job
   history), instant filters without labels (most lists), and pill buttons (comparison).
3. Wide pages keep forms at about half width with the save button at the far right of the
   card, away from the fields it saves.

### 3.6 Empty, loading and error states

| State         | Coverage                                                  |
| ------------- | --------------------------------------------------------- |
| `loading.tsx` | 8 of 62 routes                                            |
| `error.tsx`   | 1 for the whole application                               |
| `EmptyState`  | 46 files, plus at least 9 places with a bare line of text |

1. Two looks for "nothing here": a bordered card with an icon, and centred plain text
   (integration jobs, approvals and automation).
2. Most routes show nothing while they load, then everything at once.
3. One error boundary means a failure in one panel replaces the whole page.

### 3.7 Navigation

1. **The sidebar has no hierarchy.** It lists global sections only. Inside a project the
   position is shown by three stacked rows: workspace or project tabs, then environment
   tabs, then sometimes pill tabs (Security). There are two tab styles.
2. **Stale labels.** Audit Logs, Integrations and Notifications carry a "Preview" badge.
   `/audit-logs` and `/integrations` are placeholder pages that say "not connected yet" and
   name a phase, although notifications, integrations and activity exist elsewhere.
3. **Search does nothing.** The header shows "Search" and "Ctrl K" on every platform; it
   opens a dialog that says search is not connected.
4. **The dashboard describes the system, not the work.** It shows the role, counts, API
   endpoint and version, and a list of modules with "Live" and "Preview". Nothing about
   expiring credentials, approvals waiting, drift or alerts.
5. The Notifications page is laid out differently from every other page: centred, without
   breadcrumb or page header.

### 3.8 Mobile

1. **Two pages are wider than the screen** at 390 px: environment variables (458 px) and
   compare (434 px). The "Add variable" button and the value column are off screen.
2. Tab rows are cut mid word ("Member", "Share") with no sign that they scroll.
3. The project header, tabs, environment header and tabs take most of the first screen
   before any content.
4. Stat tiles stack into one full width row each and push the content down.
5. The members table loses its actions column.

### 3.9 Defects found on the way

1. **A hydration mismatch** was logged once on the environment variables page ("the server
   rendered text didn't match the client"). It did not appear in the second run. Likely a
   relative time such as "1 minute ago". To reproduce and fix in Stage 6.
2. The Next.js development badge overlaps content in every screenshot; it is not shown in a
   production build and is not a finding about the product.

## 4. Proposed direction

Keep what the product already is: quiet, neutral, dense, with one teal accent. Change
hierarchy, not personality.

1. **One level of emphasis per page.** A larger page title, section titles without a box,
   cards only for things that are objects (a project, an environment, a request).
2. **14 px as the floor for content.** 12 px stays for labels, badges and timestamps only.
3. **Position in the sidebar.** The sidebar shows the current workspace, its projects and
   the current project's environments. Tabs remain for the views of one thing, in one style.
4. **Meaning has one name.** Tokens for protected, the five severities, lifecycle statuses
   and drift results, defined once for both themes, used through one badge component.
5. **Controls you can see.** Stronger input borders in both themes; one select and one
   filter bar.
6. **One table.** `DataTable` everywhere, with a card layout below 640 px instead of a
   clipped table.
7. **A page is never blank and never all or nothing.** A skeleton for every route, an error
   boundary per section.
8. **The dashboard answers "what needs me".**

No new brand color, no illustrations, no animation beyond what exists.

## 5. Page by page

| Page                                                                        | Change                                                                                                                                                                                         |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign in, sign up, reset                                                     | Type scale and input border only                                                                                                                                                               |
| Dashboard                                                                   | Replace role, system status and module list with four panels: expiring credentials, approvals waiting for me, environments with drift, open alerts. System status moves to a small footer line |
| Projects list, workspaces list                                              | `DataTable` or cards from the shared set; one filter bar                                                                                                                                       |
| Workspace overview, members, invitations, settings                          | Section titles without boxes; save button beside the fields; members table as cards on a phone                                                                                                 |
| Approvals inbox                                                             | Shared filter bar; workspace requests shown with their own label                                                                                                                               |
| Temporary access                                                            | Shared filter bar and empty state                                                                                                                                                              |
| Security: lifecycle                                                         | Stat tiles reduced to the three that are not zero by default, the rest behind "more"; table through `DataTable`                                                                                |
| Security: monitoring                                                        | Severity tokens; detection rules through `DataTable`; alert list as cards on a phone                                                                                                           |
| Security: encryption (new)                                                  | Built in Stage 6 on the new components: provider and health, setup wizard, check, pending request, migration progress, banner while the provider is unreachable or refusing                    |
| Project overview                                                            | Environments as the main object; recent activity as a list without a box                                                                                                                       |
| Environment: variables                                                      | Fix the phone overflow; denser rows, sticky header, type badges; copy and reveal unchanged in behaviour; details and access panels below the table on a phone                                  |
| Environment: settings                                                       | Fields in one column; shared select; swatches from tokens                                                                                                                                      |
| Environment: snapshots, readiness, shares                                   | Shared empty state; readiness checks as a list with status tokens                                                                                                                              |
| Compare                                                                     | Fix the phone overflow; drift tokens; `DataTable`                                                                                                                                              |
| Project members, machines, change requests, activity, settings              | Shared table and empty states                                                                                                                                                                  |
| Integrations: overview, Vercel, GitHub Actions, jobs, approvals, automation | One filter bar; shared date field; shared empty state in place of bare text                                                                                                                    |
| Account settings                                                            | Unchanged apart from the shared components                                                                                                                                                     |
| `/audit-logs`, `/integrations`                                              | Remove the placeholders. The sidebar links to what exists, or the items go                                                                                                                     |
| Notifications                                                               | Same page frame as every other page                                                                                                                                                            |
| Not found                                                                   | Unchanged                                                                                                                                                                                      |

## 6. Stage 5 as proposed

Smaller than written, because the themes exist.

1. **Tokens.** Add named tokens for protected, severity (info, low, medium, high, critical),
   lifecycle status, drift result, and the project and environment swatches, for both themes. Raise
   the destructive foreground and the input border to pass contrast.
2. **Replace the 79 palette classes and 2 literals** with tokens.
3. **A check that fails on new ones.** An ESLint rule for class names in `apps/web` that
   refuses palette classes (`bg-white`, `text-gray-*`, `border-red-*` and so on) and literal
   colors, with the swatch definitions as the one allowed place.
4. **A contrast test** that reads the tokens and fails when a listed text pair drops below
   4.5 to 1 or a control boundary below 3 to 1, in either theme.
5. **A test for the theme:** system default, the toggle in both places, the choice kept
   after reload, and no flash (the class is on `<html>` before first paint).

## 7. Stage 6 as proposed

In this order, each with its related specs:

1. Shared pieces first: select, filter bar, date field, page frame, section, `DataTable`
   with a phone layout, skeleton and section error boundary.
2. Navigation: sidebar hierarchy, one tab style, breadcrumbs everywhere, environment
   switcher in the page frame.
3. Command palette on Ctrl or Cmd K: workspaces, projects, environments and secret names,
   from what the person may already list. Never a value.
4. Secrets table.
5. States on every route.
6. Dashboard.
7. Security, Encryption tab.
8. Phone pass on every page, then keyboard and screen reader pass.
9. Full Playwright, plus screenshot tests of the main pages in both themes.

## 8. Decisions needed

1. **Scope of Stage 5.** Accept the smaller Stage 5 in section 6, since themes, toggle and
   persistence already exist?
2. **Sidebar.** Move workspace, project and environment position into the sidebar (my
   recommendation), or keep the stacked tabs and only unify their style?
3. **Placeholder pages.** Remove `/audit-logs` and `/integrations` and the "Preview" badges,
   or build a workspace wide audit log page now? I recommend removing them; a workspace wide
   audit page is new scope.
4. **Dashboard.** Replace the current content as proposed, or keep system status prominent?
5. **Text size.** Raise content from 12 px to 14 px, which makes tables and lists a little
   taller, or keep today's density?
6. **Screenshot tests.** They are sensitive to fonts and rendering. Run them only in CI on
   Ubuntu with baselines made there, or also locally?
7. **Command palette and secret names.** Listing secret names across environments needs one
   new read route that returns names only, filtered by `secret:list`. Acceptable?

## 9. Out of scope

1. New features other than the command palette, the dashboard panels and the Encryption tab.
2. A marketing site redesign.
3. Email templates. No email is sent today.
4. Internationalisation.
