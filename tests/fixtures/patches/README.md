# Patch fixtures

Three composer patches from the varbase template's `patches.lock.json`, fetched once with curl and checked against the lock's `sha256`. All are Drupal contrib patches, licensed GPL-2.0-or-later.

| file                                         | project       | source URL                                                                                                             |
| -------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `ai--2026-11-18--3586873--mr-2204.patch`     | drupal/ai     | https://raw.githubusercontent.com/vardot/varbase-patches/refs/heads/patches/ai--2026-11-18--3586873--mr-2204.patch     |
| `gin--2026-11-18--3583491--mr-785.patch`     | drupal/gin    | https://raw.githubusercontent.com/vardot/varbase-patches/refs/heads/patches/gin--2026-11-18--3583491--mr-785.patch     |
| `gin--2026-05-19--3590827--mp-787.patch`     | drupal/gin    | https://raw.githubusercontent.com/vardot/varbase-patches/refs/heads/patches/gin--2026-05-19--3590827--mp-787.patch     |
| `webp--2026-04-15--3561953--mr-54.patch`     | drupal/webp   | https://raw.githubusercontent.com/vardot/varbase-patches/refs/heads/patches/webp--2026-04-15--3561953--mr-54.patch     |
| `canvas--2026-07-26--3591751--mr-1424.patch` | drupal/canvas | https://raw.githubusercontent.com/vardot/varbase-patches/refs/heads/patches/canvas--2026-07-26--3591751--mr-1424.patch |
| `canvas--2026-11-19--3591751--mr-1315.patch` | drupal/canvas | https://raw.githubusercontent.com/vardot/varbase-patches/refs/heads/patches/canvas--2026-11-19--3591751--mr-1315.patch |

`targets/` holds the original (pre-patch) text the spec applies to. `gin-views-view-field--status.html.twig` is the whole file. `ai-assistant-form.slice.php.txt` is lines 296 to 312 of `AiAssistantForm.php` (drupal/ai), which the spec uses for the offset case. Both were recovered by reverse-applying the patch to the varbase tree.
