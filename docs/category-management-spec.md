# Spec delta: admin category management with pictures (V1)

Status: proposed (owner request, 10 December 2026). Owner's words: "In the admin panel, let me edit the product categories, like Traditional Sweets and Ghee Sweets. For each category, I want to be able to change its name and also upload or replace its image, so the website shows the updated category images." Then: "all the crud operations should be done".

## Objective

Admins can add, list, rename and delete categories. They can also add, change or remove each category's picture. The shop's category carousel and category lists show the change within about a minute, the time the edge cache keeps the list.

## Current behaviour

- `GET /api/v1/admin/categories` lists the active categories (name and slug). `POST` adds one. `PATCH /:slug` renames one, and its slug never changes. All of this is in `server/infrastructure/adminCatalog.ts`.
- There is no delete and no picture control. In `postgresCatalog.categories()` the shop's picture comes from code: first the built-in presentation list in `shared/catalog.ts`, then `defaultCategoryImages` (Seasonal Fruits), then the generic hero.
- The duplicate-name checks on add and rename also count deleted (inactive) categories.
- Public product queries already require `category.active`.

## New behaviour

### Rules

1. A category's web address (slug) never changes.
2. Delete is soft: it sets `active = false`. The row stays for order history and archived products.
3. A category that still has active products can't be deleted. The admin moves or archives those products first.
4. Adding a name whose web address belongs to a deleted category brings that category back. It takes the typed name and keeps its old picture.
5. Name checks count active categories only.
6. The shop's picture order is: the admin picture, then the built-in picture, then `defaultCategoryImages`, then the generic hero.
7. Lookups by slug or by picture key use a `Map` or an own-property check, because names like "Constructor" are valid.

### Routes

All routes sit under `/api/v1/admin`, on the same router as the current category routes. They keep its admin session, CSRF check and rate limits. Errors use the house shape `{ error: { code, message }, requestId }`.

| Method and path | Body | Success | Errors |
|---|---|---|---|
| `GET /categories` | none | 200 `{ data: [{ name, slug, image, customImage }] }` | none |
| `POST /categories` | `{ name }` | 201 `{ data: { name, slug } }`. Creates, or restores under rule 4 | 400 `INVALID_INPUT`. 409 `CATEGORY_EXISTS`, for active matches only |
| `PATCH /categories/:slug` | `{ name }` | 200 `{ data: { slug, name } }` (unchanged) | 400 `INVALID_INPUT`. 404 `NOT_FOUND`. 409 `CATEGORY_EXISTS`, for active matches only |
| `DELETE /categories/:slug` | none | 204 | 400 `INVALID_INPUT`. 404 `NOT_FOUND` when unknown or already deleted. 409 `CATEGORY_IN_USE`: "Move or archive this category's products first." |
| `PUT /categories/:slug/image` | `{ imageData }` | 200 `{ data: { slug, name, image, customImage: true } }` | 400 `INVALID_INPUT` for a bad slug. 400 `INVALID_IMAGE`: "Use a JPEG, PNG or WebP picture up to 2 MB." 404 `NOT_FOUND`. 413 from the body limit |
| `DELETE /categories/:slug/image` | none | 200 `{ data: { slug, name, image, customImage: false } }`. Repeating it is safe | 400 `INVALID_INPUT`. 404 `NOT_FOUND` |

- `image` is always the picture the shop shows for that category, following rule 6.
- `customImage` says whether an admin picture is set.

### Picture upload (`PUT /categories/:slug/image`)

1. Check the slug format the way PATCH does.
2. Parse the body with `json({ limit: '3mb', inflate: false })` and `z.strictObject({ imageData: z.string() })`.
3. Decode with the same code products use.
   - It accepts only a `data:image/(jpeg|png|webp);base64,...` URL, at most 2 MB decoded.
   - The file signature must match the type, and the image must have one frame.
   - `normalizeProductImage` converts it to WebP.
4. Confirm the category exists and is active. If not, return 404 before any upload.
5. Upload with `adminMedia().save()`, which uses the server's own Cloudinary credentials. Then run `recheckAdmin`, as product saves do.
6. In one transaction, run `updateMany({ where: { slug, active: true }, data: { imageObjectKey } })` and record the audit action `Category picture changed`. If no row changed, return 404.

### Storage

- Add `Category.imageObjectKey String? @db.VarChar(512)`, the same size as `ProductMedia.objectKey`.
- Add the migration `server/prisma/migrations/20261210000100_category_image/migration.sql`: `ALTER TABLE "Category" ADD COLUMN "imageObjectKey" VARCHAR(512);`. The column is additive and nullable, so old code ignores it after a rollback.
- New audit actions: `Category deleted`, `Category restored`, `Category picture changed`, `Category picture removed`.

### Shop

- `GET /api/v1/categories` keeps its shape, and `image` follows rule 6.
- The storefront maps `image` as it does today: `bundledImages`, then `cloudinaryMedia`. An admin picture is an approved `https://res.cloudinary.com/...` URL, so it passes through unchanged.
- `shared/cloudinaryMedia.ts` should look up manifest keys with an own-property check, as `catalogClient` now does.
- A deleted category disappears from the carousel and the category lists. Its products are hidden already.

### Admin page (`src/pages/AdminPage.tsx`)

- Each category row shows a small round picture (the one the shop shows), the name, and **Edit** and **Delete** buttons.
- The Add and Edit dialogs keep the name field and add a **Picture** part:
  - The current picture as a round preview, with alt text "Current picture for {name}".
  - **Choose a picture**: a file input that accepts `image/jpeg,image/png,image/webp`. The browser checks the type and the 2 MB limit and shows the field error "Use a JPEG, PNG or WebP picture up to 2 MB."
  - A preview of the chosen picture.
  - **Remove picture**, shown only when `customImage` is true. The shop then shows the built-in picture again.
- **Save category** applies everything at once:
  - Edit: PATCH if the name changed, then PUT or DELETE `/image` if the picture changed.
  - Add: POST, then PUT if a picture was chosen.
  - If the name saves but the picture fails, keep the dialog open with the chosen file and say "The name was saved, but the picture wasn't. Try again."
- **Delete** opens a confirm dialog: "Delete {name}? Shoppers won't see this category any more. You can bring it back by adding the same name again." The buttons are **Delete category** and **Cancel**.
  - On 409, show "Move or archive the products in {name} first."
  - On 204, show "Category deleted." If the category filter points at this category, reset it.
- After any change, call `setCatalogReload` and `notifyCatalogChanged()`, and show a notice that ends with the existing `shoppersSee` text.
- Preview mode (`persistent` false) shows no picture or Delete controls.
- Reuse the product dialog's code that turns a file into a data URL. Add no new dependency.
- Accessibility (house rules):
  - Every control has a label.
  - Errors are announced with `role="alert"`, and saving buttons set `aria-busy`.
  - When a dialog closes, focus goes back to the button that opened it.
  - Targets are at least 44 px.
  - Every flow works by keyboard alone.
  - Nothing scrolls sideways at 320 px.
  - Reduced motion is respected.

## Who does what

| Owner | Branch (from `codex/category-crud`) | Files |
|---|---|---|
| Backend | `codex/category-crud-api` | `server/prisma/schema.prisma`, the new migration, `server/infrastructure/adminCatalog.ts`, `server/infrastructure/postgresCatalog.ts`, server tests, `docs/api-contracts.md` (only editor of the contract), `docs/DATABASE_SCHEMA.md` |
| Frontend | `codex/category-crud-ui` | `src/pages/AdminPage.tsx` and its CSS, `shared/cloudinaryMedia.ts`, `server/checkout.browser.test.mjs` (admin category flow), `tests/storefront-a11y.test.mjs`, `docs/PRODUCTION_ADMIN.md` |

- Frontend builds against this contract. For the end-to-end browser run, it merges Backend's branch (merge, never rebase).
- The master merges both into `codex/category-crud` to make the release candidate.

## Success criteria

1. An admin adds "Test Category" with a picture. It appears in the home carousel with that picture, inside the circle with the label clear, and in the product form's category list.
2. An admin renames a category. The shop shows the new name, and `/sweets/{slug}` still works.
3. An admin changes the picture of a built-in category (Traditional Sweets), and the shop shows it. Removing it brings back the built-in picture.
4. A picture of any shape shows as a circle. Files that aren't images, are over 2 MB, or don't match their type are refused with the clear message, and nothing is uploaded.
5. Deleting an empty category removes it from the shop and from the admin lists. Deleting one with active products is refused with the clear message, and nothing changes.
6. Adding a deleted category's name again brings it back with its picture.
7. Every route above refuses requests that lack an admin session or the CSRF header, like the current category routes do. Every change writes an audit event.
8. Every flow works by keyboard alone, at 320 px and at 1280 px.
9. The existing suites stay green and the new tests pass. The Tester and the auditor pass it.

## Must not change

- The request and response shapes of the current POST and PATCH routes.
- The shape of the public categories list.
- Slugs, which stay the same on rename.
- Product, checkout, payment, order and session behaviour.
- The CSP (it already allows `https:` and `blob:` images).

## Out of scope (deferred)

- Reordering categories. They stay in the order they were created; not asked for.
- Category description text. Not asked for.
- Deleting replaced or removed pictures from Cloudinary. That needs server delete calls, and the files are small.
- Crop and position controls. Pictures are cropped to the centre.
- Hard delete, and moving all of a category's products at once.
- Sitemap entries and prerendered pages for categories added in the admin. These come from the built-in list in `shared/catalog.ts` today.
- The new column in the MySQL (Hostinger) schema. Backend adds it with Task B on its MySQL branch.
- A product saved into a category at the same moment that category is deleted stays hidden from the shop until someone moves it. This is accepted at this shop's load. Mark it in the code with a `shortcut:` comment.

## Commands

- `npx tsc -b --force` and `npm run build:api`.
- `npm test`, which needs Redis.
- The Postgres suites (`npm run test:orders:postgres` and the admin Postgres tests), run on a throwaway local `postgres:17-alpine` or `postgres:18-alpine` container.
- `VITE_SITE_URL=https://srikanagadharasweets.vercel.app npm run test:seo`.
- `npm run test:checkout:browser`, which needs a CI-like test-site build and `SKS_TEST_CHROME`.

## Testing

### Backend

Write these in `server/productionAdmin.postgres.test.mjs`. Inject a stub uploader; never call Cloudinary.

- Deleting a category:
  - An empty category gives 204.
  - A category in use gives 409.
  - An unknown or already deleted category gives 404.
- Restoring a category with POST.
- Renaming a category to a deleted category's name.
- Uploading a picture with PUT:
  - Cases: a valid file, an invalid one, one over 2 MB, and one whose type doesn't match.
  - An unknown slug gives 404 with no upload call.
  - Slug `constructor`.
- Removing a picture with DELETE.
- Requests without a session or CSRF header are refused.
- Audit rows.
- The migration on a fresh database, and on one at the previous migration.

In `server/catalog.test.mjs`, add a row with `imageObjectKey` that wins over the built-in picture.

### Frontend

In `server/checkout.browser.test.mjs`, cover these:

- The whole admin flow: add with a picture, rename, change the picture, remove the picture, delete, and a refused delete.
- The keyboard-only path.
- No sideways overflow at 320 px.
- The home carousel showing the new picture.

`tests/storefront-a11y.test.mjs` covers the dialog markup.

## Boundaries

- **Always:**
  - Migrations only add.
  - The server validates everything.
  - Upload only after the category is confirmed.
  - Run `recheckAdmin` after the upload.
  - Write an audit event for every change.
  - Use the house error shape.
  - Stage only reviewed paths.
  - Merge, never rebase.
  - Use throwaway data.
- **Ask the master first:**
  - Any other change to a public response shape.
  - A new dependency.
  - CI or workflow edits.
  - Hard deletes.
  - Files outside your area.
- **Never:**
  - Handle Cloudinary credentials or call Cloudinary from tests.
  - Use production data or credentials.
  - Push or merge to `main`.
  - Delete or reset branches.
  - Publish security findings.
