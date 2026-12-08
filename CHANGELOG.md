# Changelog

All notable changes to Dash. Versions from 0.4.0 on match the GitHub releases.

## [1.3.2] — 2026-12-08
### Changed
- Clicking outside a task you are editing cancels the edit.
- The Date and Folder buttons look pressed while their list is open.
### Fixed
- Opening a task's notes no longer slides the whole list sideways; the notes panel slides in instead.
- In the add-a-task bar, the calendar opens under the Date button, and opening the folder list closes it instead of covering it.

## [1.3.1] — 2026-11-30
### Added
- Turning off sharing with other Windows accounts asks whether to take the shared tasks with you: all of them, with folders, notes and files. The shared list stays as it is.
- If sharing is already off, Settings can copy the tasks from the shared list.
### Fixed
- After an update Dash opens its window. If it had been started at login, it came back only in the tray and seemed not to open.
- With sharing off, deleting a task or a file no longer also deletes the file from the shared list.

## [1.3.0] — 2026-11-30
### Added
- The quick-add panel opens out of a dash that draws itself, and closes back onto it.
- Finishing a task draws its tick and strikes it through before it leaves the list.
- Tasks glide to their new place, the filter and folder highlights slide, and menus, the calendar and the notes panel animate.
### Changed
- A calmer look: flat buttons and cards, and lighter text in IBM Plex Sans. Quick-add no longer looks like glass.
- The quick-add panel is always exactly as tall as what is in it.
- If the quick-add panel is open behind another window, the hotkey brings it to the front instead of closing it.

## [1.2.2] — 2026-11-17
### Changed
- After an update, "What's new" lists up to ten versions you skipped, not three.
### Fixed
- The Settings cog no longer hops a pixel when it starts or stops turning.

## [1.2.1] — 2026-11-17
### Changed
- The "What's new" card and the update notes are easier to read: coloured New, Improved and Fixed labels, a bullet per change, and older versions folded to one line each.
### Fixed
- The Settings cog turns one tooth when you point at it and no longer jumps when the mouse leaves.

## [1.2.0] — 2026-11-17
### Added
- The Settings cog turns when you point at it.
### Changed
- Before you install an update, its notes list every version you would get, not only the newest.

## [1.1.0] — 2026-11-17
### Added
- Settings and the update notice show what is new in an update before you install it.

## [1.0.0] — 2026-11-17
### Added
- The quick-add panel keeps what you typed but did not add when it closes, and shows it again next time. Adding a task still empties it. Switch off in Settings ("Keep unsent text in the quick-add panel") to start empty every time.
### Changed
- Dash is 1.0: its first stable version.

## [0.5.0] — 2026-11-17
### Added
- Install updates from inside Dash: "Install" in the update notice or in Settings downloads the new version, checks it is signed by Dash, installs it and restarts. Your tasks stay. (This version itself is the last one to install by hand.)
### Changed
- Dash's code is public on GitHub, so the update check now finds new versions.

## [0.4.2] — 2026-11-16
### Added
- "What's new": after an update, the main window shows what changed since the version you had.
### Changed
- The release pages on GitHub list the changes from this changelog.

## [0.4.1] — 2026-11-16
### Fixed
- Windows: the quick-add panel no longer freezes on its first frame when it opens over the main window.

## [0.4.0] — 2026-11-16
### Added
- Attach files to a task's notes: pick them, drop them in or paste them.
- Update check once a day, with a switch and "Check now" in Settings and a small notice when a new version is out.
- The main window opens on the folder you had open last.
- Downloads for Windows (x64) and macOS (Apple Silicon and Intel, macOS 11 or later), each with a SHA-256 checksum.
### Changed
- Leaving the "Next week" view goes back to Active instead of All.
- The windows only ever show Dash's own pages.
### Fixed
- Notes typed in the main window's composer are saved with the new task instead of being lost.
- The hotkey, "Stay on top of fullscreen apps" and the update switch no longer reset themselves after a PC restart.
- "Next week" covers the whole of next week, not just the next 7 days.

## [0.3.2] — 2026-09-21
### Added
- Add notes while creating a task, in the quick-add window and in the main window.

## [0.3.1] — 2026-09-18
### Added
- Notes on tasks: a sidebar on the right that saves as you type; the first line shows under the task title.
- "Stay on top of fullscreen apps" for the quick-add window.
- In a narrow window the folders slide in from a menu button.
### Changed
- The list opens on Active tasks.
### Fixed
- A task deleted while accounts are linked no longer comes back after linking again.

## [0.3.0] — 2026-08-25
### Added
- Folders: file tasks into named folders, browse them from a sidebar, pick one in the composer or on each task, and move several tasks at once with multi-select. Deleting a folder asks first and keeps its tasks.
- Account linking in Settings: the accounts on this computer share one task list; this account's tasks are merged in the first time.
- A "Next week" view in the sort menu.
### Changed
- New app icon and a neutral graphite look, light and dark.
- The calendar starts weeks on Monday, and tasks are sorted by due date by default.
- The quick-add window is frosted glass again, with its fluid entrance.

## [0.2.0] — 2026-07-17
### Added
- The installer can install Dash for everyone on this computer.
### Changed
- Started at login, Dash stays in the tray instead of opening its window.
- New icons throughout.
### Fixed
- Start at login keeps pointing at the current copy of Dash.

## [0.1.0] — 2026-06-29
### Added
- First release: a to-do list in the tray, a global hotkey that opens a quick-add window from anywhere, due dates, and a main window to filter, sort, edit and complete tasks.
