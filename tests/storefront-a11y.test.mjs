import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { createServer } from 'vite'

let vite
let hero
let categories
let shopping
let bagMessage
let gate
let emailSignIn
let announcements
let welcome
let loading
let loaderLine

before(async () => {
  vite = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    // Load the router's ESM build, as Node does, so the components and this test share one copy.
    ssr: { resolve: { externalConditions: ['node', 'module-sync'] } },
    resolve: { alias: { '@': '/src' } },
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
  })
  hero = await vite.ssrLoadModule('/src/components/ui/portal-carousel.tsx')
  categories = await vite.ssrLoadModule('/src/components/ui/card-carousel.tsx')
  shopping = await vite.ssrLoadModule('/src/components/ShoppingOverlays.tsx')
  bagMessage = await vite.ssrLoadModule('/src/components/AddedToBagMessage.tsx')
  gate = await vite.ssrLoadModule('/src/data/signInGate.ts')
  emailSignIn = await vite.ssrLoadModule('/src/components/EmailSignIn.tsx')
  announcements = await vite.ssrLoadModule('/src/components/AnnouncementBar.tsx')
  welcome = await vite.ssrLoadModule('/src/components/StoreWelcome.tsx')
  loading = await vite.ssrLoadModule('/src/components/StoreLoading.tsx')
  ;({ loaderLine } = await vite.ssrLoadModule('/shared/loaderLine.ts'))
})

after(async () => { await vite?.close() })

const slides = [1, 2, 3].map(n => ({ src: `https://res.cloudinary.com/fixture/image/upload/slide-${n}.webp`, title: `Sweet ${n}`, route: `sweets/${n}` }))

test('the hero slideshow never advances by itself under reduced motion until the visitor presses play', () => {
  assert.equal(hero.autoplays(3, true, null, true), false, 'reduced motion starts paused')
  assert.equal(hero.autoplays(3, true, false, true), true, 'pressing play overrides it')
  assert.equal(hero.autoplays(3, true, null, false), true)
  assert.equal(hero.autoplays(3, true, true, false), false, 'pause stops it')
  assert.equal(hero.autoplays(3, false, null, false), false, 'off screen')
  assert.equal(hero.autoplays(1, true, null, false), false, 'a single slide')
})

test('the hero has a pause control and stays quiet for screen readers while it autoplays', () => {
  const html = renderToString(createElement(hero.default, { images: slides }))
  assert.match(html, /<button type="button" class="portal-carousel__toggle" aria-label="Pause slideshow">/)
  assert.match(html, /<p class="sr-only" aria-live="off">Product 1 of 3: Sweet 1<\/p>/)
})

test('the category carousel loop copies are hidden from screen readers and the Tab order', () => {
  const html = renderToString(createElement(categories.default, { images: slides, onSelect: () => {} }))
  assert.equal(html.match(/class="category-carousel__image-button"/g).length, 9, 'three copies render for the loop')
  assert.equal(html.match(/class="category-carousel__slide" aria-hidden="true"/g).length, 6)
  assert.equal(html.match(/tabindex="-1"/g).length, 6)
  const reachable = html.split('class="category-carousel__slide"').slice(1).filter(slide => !slide.startsWith(' aria-hidden'))
  assert.deepEqual(reachable.map(slide => slide.match(/aria-label="([^"]+)"/)[1]), ['Select Sweet 1', 'Select Sweet 2', 'Select Sweet 3'])
})

test('only a fresh visit that lands on the home page draws the top first; a #link, reload or Back draws it all at once', async () => {
  const { drawsTopFirst } = await vite.ssrLoadModule('/src/pages/HomePage.tsx')
  assert.equal(drawsTopFirst('/', '', 'navigate'), true)
  for (const [path, hash, type] of [['/', '#bestsellers', 'navigate'], ['/about', '', 'navigate'], ['/', '', 'reload'], ['/', '', 'back_forward'], ['/', '', undefined]]) {
    assert.equal(drawsTopFirst(path, hash, type), false, path + hash + ' ' + type)
  }
})

test('cart quantity changes are announced with the new quantity and subtotal', () => {
  const product = { id: 7, name: 'Mysore Pak', prices: { '250g': 180 } }
  const cart = [{ product, weight: '250g', quantity: 2 }]
  const changed = { id: 7, weight: '250g', name: 'Mysore Pak' }
  assert.equal(shopping.cartStatusText(cart, null, 360), '', 'nothing before the first change')
  assert.match(shopping.cartStatusText(cart, changed, 360), /^Mysore Pak, quantity 2\. Subtotal .*360.*\.$/)
  assert.match(shopping.cartStatusText([], changed, 0), /^Mysore Pak removed\. Subtotal /)
  const html = renderToString(createElement(MemoryRouter, null, createElement(shopping.CartDrawer, {
    standalone: true, cart, cartCount: 2, cartTotal: 360, onClose: () => {}, onUpdateQuantity: () => {}, onBrowse: () => {},
  })))
  assert.match(html, /<p class="sr-only" role="status"><\/p>/, 'the live region is present before any change')
})

test('the added-to-bag message names the product and weight, and an offer box has no gram weight', () => {
  assert.equal(bagMessage.addedToBagText({ id: 7, name: 'Mysore Pak' }, '500g'), 'Mysore Pak, 500g added to your bag')
  assert.equal(bagMessage.addedToBagText({ id: -3, name: 'ASSORTED SWEETS' }, '250g'), 'ASSORTED SWEETS added to your bag')
})

test('the added-to-bag status region is rendered empty before the first add; the message has a labelled close button', () => {
  const render = message => renderToString(createElement(bagMessage.AddedToBagMessage, { message, onClose: () => {} }))
  const empty = render(null)
  assert.match(empty, /role="status"/, 'the live region exists before any add')
  assert.doesNotMatch(empty, /<button/, 'nothing to close yet')
  const shown = render({ id: 1, text: 'Mysore Pak, 500g added to your bag' })
  assert.match(shown, /role="status"/)
  // The announcement is the status region's text alone; the close button sits outside it, so it is not read with every add.
  const live = shown.match(/<p[^>]*role="status"[^>]*>(.*?)<\/p>/s)?.[1] ?? ''
  assert.match(live, /Mysore Pak, 500g added to your bag/)
  assert.doesNotMatch(live, /<button/, 'the close button is not inside the live region')
  assert.match(shown, /<button[^>]*type="button"[^>]*aria-label="Close message"|<button[^>]*aria-label="Close message"[^>]*type="button"/, 'a real button with its label')
})

test('a focused control under the added-to-bag message is detected, so the message can step aside (WCAG 2.4.11)', () => {
  const box = { left: 12, top: 105, right: 308, bottom: 158 }
  // The Tester's failing case at 320 px: the Quick view button lies wholly inside the message.
  assert.equal(bagMessage.rectsOverlap({ left: 102, top: 114, right: 218, bottom: 150 }, box), true, 'wholly covered')
  assert.equal(bagMessage.rectsOverlap({ left: 250, top: 140, right: 340, bottom: 200 }, box), true, 'partly covered')
  assert.equal(bagMessage.rectsOverlap({ left: 102, top: 158, right: 218, bottom: 200 }, box), false, 'touching the bottom edge is clear')
  assert.equal(bagMessage.rectsOverlap({ left: 308, top: 114, right: 400, bottom: 150 }, box), false, 'touching the right edge is clear')
  assert.equal(bagMessage.rectsOverlap({ left: 102, top: 300, right: 218, bottom: 340 }, box), false, 'far below')
  assert.equal(bagMessage.rectsOverlap({ left: 0, top: 0, right: 0, bottom: 0 }, box), false, 'an element with no box')
})

test('a focused control is scrolled clear of the sticky header and the welcome panel', () => {
  const header = 145, panelTop = 600
  assert.equal(welcome.focusLift(300, 400, panelTop, header), 0, 'already clear')
  assert.equal(welcome.focusLift(550, 640, panelTop, header), 48, 'lifted 8px above the panel')
  assert.equal(welcome.focusLift(90, 200, panelTop, header), -55, 'brought down from under the header')
  assert.equal(welcome.focusLift(200, 900, panelTop, header), 55, 'too tall to fit: stops with its top at the header')
  assert.equal(welcome.focusLift(90, 900, panelTop, header), -55, 'too tall, under both: its top shows first')
})

test('the announcement marquee has a pause control and keeps its text for screen readers', () => {
  const html = renderToString(createElement(announcements.AnnouncementBar, { messages: ['Fresh daily', 'Gift boxes'] }))
  assert.match(html, /aria-label="Pause announcements"/)
  assert.match(html, /<p class="sr-only">Fresh daily • Gift boxes<\/p>/)
})

test('the page loader names the page it opens, and a browser reload only asks the visitor to wait', () => {
  assert.equal(loaderLine('/'), 'Welcome to Kanagadhara Sweets')
  assert.equal(loaderLine('home'), 'Welcome to Kanagadhara Sweets')
  assert.equal(loaderLine('shop-all'), 'Fresh sweets for every celebration')
  assert.equal(loaderLine('/sweets/laddu/motichoor-laddu'), 'Fresh sweets for every celebration')
  assert.equal(loaderLine('special-offers'), "Today's sweet offers")
  assert.equal(loaderLine('our-story#our-values'), 'Some recipes carry memories.')
  assert.equal(loaderLine('/about'), 'Some recipes carry memories.')
  for (const path of ['contact', 'track-order', '/shipping', '/policies/terms', 'bulk-orders', 'festival/diwali']) assert.equal(loaderLine(path), 'We are here to help.', path)
  assert.equal(loaderLine('account'), 'Opening your account')
  assert.equal(loaderLine('/account/wishlist'), 'Fresh sweets for every celebration')
  assert.equal(loaderLine('/unknown-page'), 'Welcome to Kanagadhara Sweets')
  assert.equal(loaderLine('our-story', true), 'Please wait')
})

test('the page loader is a polite status with the logo and its line, and never takes focus', () => {
  const html = renderToString(createElement(loading.default, { line: 'Some recipes carry memories.' }))
  assert.match(html, /role="status"/)
  assert.match(html, /aria-live="polite"/)
  assert.match(html, /<img[^>]+alt=""/)
  assert.match(html, /Some recipes carry memories./)
  assert.doesNotMatch(html, /tabindex|<button|<a /i)
  assert.doesNotMatch(html, /Please wait…/, 'the slow line waits 2 s')
})

test('About opens its own page, and the contact and help page no longer carries it', async () => {
  const { AboutPage } = await vite.ssrLoadModule('/src/pages/AboutPage.tsx')
  // The enquiry client reads the host name when it loads; a hosted name keeps the static inbox switch.
  globalThis.window = { location: { hostname: 'shop.test' } }
  const { InfoPage } = await vite.ssrLoadModule('/src/pages/InfoPage.tsx').finally(() => { delete globalThis.window })
  const about = renderToString(createElement(MemoryRouter, null, createElement(AboutPage)))
  // The Kaju Katli making story opens the page; the family note follows it.
  assert.match(about, /<h1 id="kitchen-title">How Kaju Katli <em>comes together.<\/em><\/h1>/)
  assert.match(about, /<h2>Some recipes carry <em>memories.<\/em><\/h2>/)
  assert.deepEqual(about.match(/<h[1-6]/g).map(tag => Number(tag[2])), [1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 2, 2, 2], 'one h1, no skipped levels')
  // Nobody can visit the shop, so the page does not say "visit" even about gifts.
  assert.doesNotMatch(about, /\bvisit/i)
  assert.match(about, /the treat you take along to friends[^]*When you go to someone’s home, start with the sweet/)
  // The owner's words on what the shop sells come straight after the film, before the family note.
  assert.match(about, /<\/ol>.*<h2 id="about-sweets-title">The sweets of Ambur, sent to your home<\/h2><p>Every celebration in Tamil Nadu[^<]+SHAKSHA GROUP LLP\.<\/p>.*A note from our family/s)
  assert.match(about, /<h2 id="about-india-title">We send our sweets <em>all over India\.<\/em><\/h2>/)
  assert.match(about, /href="\/tamil-nadu-sweets-delivery"/)
  // The kitchen story reads as six chapters on its own; the footage only loads in the browser, hidden from screen readers.
  const kitchen = about.match(/<ol class="ks-kitchen__chapters">(.*?)<\/ol>/)[1]
  assert.equal(kitchen.match(/<li class="ks-kitchen__chapter">/g).length, 6)
  assert.match(about, /<div class="ks-kitchen__canvas" aria-hidden="true">/)
  assert.doesNotMatch(about, /<video|<canvas/)
  const images = about.match(/<img [^>]*>/g)
  assert.ok(images.every(img => /width="\d+"/.test(img) && /height="\d+"/.test(img)), 'every picture keeps its room')
  for (const group of ['start', 'end']) {
    const plates = about.match(new RegExp(`<div class="ks-about-plates ks-about-plates--${group}" aria-hidden="true">(.*?)</div>`))[1]
    assert.equal(plates.match(/<img [^>]*alt=""/g).length, 3, 'three decorative plates in each hidden group')
  }
  assert.deepEqual(images.slice(0, 6).map(img => img.includes('loading="lazy"')), [false, false, true, false, false, true],
    'the plates shown only from 960 px load lazily, so phones skip them')
  const cutouts = images.filter(img => img.includes('ks-about-cutout'))
  assert.equal(cutouts.length, 5, 'four story steps and the gifting band each have a cut-out')
  assert.ok(cutouts.every(img => /alt="[^"]{8,}"/.test(img) && /srcSet="[^"]+ 480w/i.test(img) && img.includes('loading="lazy"')),
    'the cut-outs describe themselves, offer sizes and load lazily')
  const sources = images.map(img => img.match(/src="([^"]+)"/)[1])
  assert.equal(new Set(sources).size, sources.length, 'no picture repeats on the page')
  const { aboutPhotos } = await vite.ssrLoadModule('/src/pages/about/photos.ts')
  const paths = [...aboutPhotos.plates, ...Object.values(aboutPhotos.story).map(photo => photo.path), aboutPhotos.giving.path]
  assert.equal(new Set(paths).size, 11, 'each photo is used once, and no cut-out is a hero plate')
  for (const route of ['/shop-all', '/contact', '/bulk-enquiry']) assert.match(about, new RegExp(`href="${route}"`))
  const info = renderToString(createElement(MemoryRouter, null, createElement(InfoPage, { page: 'contact' })))
  assert.match(info, /<h1>Contact and help<\/h1>/)
  assert.doesNotMatch(info, /A note from our family|href="\/our-story"/)
  // The forms start with India, so the phone field opens with India's +91 in its country-code button.
  assert.match(info, /<button[^>]*aria-label="Country code, India \+91"/)
  // The shared form design: a required note, grouped fields, short labels with no "(optional)".
  assert.match(info, /<p class="ks-form-note">Fields marked \* are required<\/p>/)
  assert.deepEqual(info.match(/<legend>[^<]+<\/legend>/g), ['<legend>Your details</legend>', '<legend>Your message</legend>'])
  assert.doesNotMatch(info, /\(optional\)/)
  assert.match(info, /<textarea[^>]* name="message"[^>]* maxLength="1500"[^>]* required=""/)
  assert.match(info, /class="ks-field-hint">0 \/ 1500 characters</)
  assert.equal(info.match(/class="ks-field-error"/g).length, info.match(/<(input|select|textarea) (?![^>]*type="checkbox")/g).length, 'every control but the tick has its error line')
  const grievance = renderToString(createElement(MemoryRouter, null, createElement(InfoPage, { page: 'grievance' })))
  assert.match(grievance, /<textarea[^>]* name="details"[^>]* data-missing="Describe what happened"/, 'not "Enter your what happened"')
  // The privacy intro names the Cookie policy, so its section links there.
  const privacy = renderToString(createElement(MemoryRouter, null, createElement(InfoPage, { page: 'privacy' }))).match(/<section[^>]* id="info-privacy"[\s\S]*?<\/section>/)[0]
  assert.match(privacy, /<a href="\/cookies"[^>]*>Read the cookie policy<\/a>/)
})

test('a field links its label, required star, hint and error line to its control', async () => {
  const { Field } = await vite.ssrLoadModule('/src/components/Field.tsx')
  const html = renderToString(createElement(Field, { label: 'PIN code', hint: '6 digits' }, createElement('input', { name: 'pincode', required: true })))
  const id = html.match(/<input[^>]* id="([^"]+)"/)[1]
  assert.ok(html.includes(`<label for="${id}">PIN code<span class="ks-field-star" aria-hidden="true">*</span></label>`), 'label for/id, star hidden from screen readers')
  assert.match(html, /<input[^>]* required=""/, 'the control keeps required, so screen readers still say it')
  assert.ok(html.includes(`aria-describedby="${id}-hint ${id}-error"`), 'the hint and the error line describe the control')
  assert.ok(html.includes(`<p id="${id}-hint" class="ks-field-hint">6 digits</p>`))
  assert.ok(html.includes(`<p id="${id}-error" class="ks-field-error"></p>`), 'the error line is there, empty, before any check')
  const optional = renderToString(createElement(Field, { label: 'Company' }, createElement('input', { name: 'company', id: 'company', 'aria-describedby': 'note' })))
  assert.doesNotMatch(optional, /ks-field-star|ks-field-hint/, 'no star and no hint when neither applies')
  assert.match(optional, /<label for="company">Company<\/label>/, 'an id the control already has is kept')
  assert.match(optional, /aria-describedby="note company-error"/, 'and so is its own description')
})

test('each kind of invalid value gets its own plain message', async () => {
  const { validityMessage } = await vite.ssrLoadModule('/src/data/formValidation.ts')
  const email = { label: 'Email', type: 'email', value: 'ab', minLength: 3, maxLength: 10, min: '', max: '', step: '', own: true, message: 'Browser text' }
  const say = (flag, facts = {}) => validityMessage({ [flag]: true }, { ...email, ...facts })
  assert.equal(say('valueMissing'), 'Enter your email')
  assert.equal(say('valueMissing', { label: 'PIN code' }), 'Enter your PIN code', 'an abbreviation keeps its capitals')
  assert.equal(say('valueMissing', { label: 'Product name', own: false }), 'Enter product name', 'admin fields are not "yours"')
  assert.equal(say('valueMissing', { label: 'Delivery slot', type: 'select-one' }), 'Choose your delivery slot')
  assert.equal(say('valueMissing', { type: 'checkbox' }), 'Tick this box to continue')
  assert.equal(say('valueMissing', { missing: 'Add a photo of the sweet' }), 'Add a photo of the sweet', 'a field can name its own message')
  assert.equal(say('typeMismatch'), 'Enter an email address like name@example.com')
  assert.equal(say('typeMismatch', { type: 'url' }), 'Enter a web address that starts with https://')
  assert.equal(say('patternMismatch', { error: 'Enter a 10-digit Indian mobile number' }), 'Enter a 10-digit Indian mobile number')
  assert.equal(say('patternMismatch'), 'Check the format of your email')
  assert.equal(say('tooShort'), 'Use at least 3 characters (you have 2)')
  assert.equal(say('tooLong'), 'Use 10 characters or fewer')
  const stock = { label: 'Stock', type: 'number', own: false }
  assert.equal(say('rangeUnderflow', { ...stock, min: '1', max: '99' }), 'Enter a number from 1 to 99')
  assert.equal(say('rangeOverflow', { ...stock, min: '1', max: '99' }), 'Enter a number from 1 to 99')
  assert.equal(say('rangeUnderflow', { ...stock, min: '0' }), 'Enter 0 or more')
  assert.equal(say('rangeOverflow', { ...stock, max: '500' }), 'Enter 500 or less')
  assert.equal(say('rangeUnderflow', { type: 'date', min: '2026-12-07' }), 'Choose a date from 7 Dec 2026')
  assert.equal(say('rangeOverflow', { type: 'date', max: '2026-12-31' }), 'Choose a date up to 31 Dec 2026')
  assert.equal(say('stepMismatch', stock), 'Enter a whole number')
  assert.equal(say('stepMismatch', { ...stock, step: '0.5' }), 'Use steps of 0.5')
  assert.equal(say('badInput', stock), 'Enter a number')
  assert.equal(say('customError', { message: 'This email is already invited' }), 'This email is already invited')
})

test('an Indian mobile number keeps only its 10 digits, however it is typed or pasted', async () => {
  const { cleanIndianMobile } = await vite.ssrLoadModule('/src/components/PhoneField.tsx')
  for (const typed of ['9876543210', '+91 98765 43210', '+91-98765-43210', '919876543210', '098765 43210', ' 98765-43210 ']) {
    assert.equal(cleanIndianMobile(typed), '9876543210', typed)
  }
  assert.equal(cleanIndianMobile('91987654'), '91987654', 'a short number keeps its 91 so the pattern can flag it')
  assert.equal(cleanIndianMobile('09876'), '09876')
})

test('the phone field shows India\'s +91 in its country-code button, and the full international field when no code is known', async () => {
  const { PhoneField, fullPhone } = await vite.ssrLoadModule('/src/components/PhoneField.tsx')
  for (const country of ['India', ' india ', '']) {
    const html = renderToString(createElement(PhoneField, { country }))
    assert.match(html, /aria-label="Country code, India \+91"/, `India for "${country}"`)
    assert.match(html, /Mobile number/)
    assert.doesNotMatch(html, /with country code/)
    assert.match(html, /pattern="\[6-9\]\[0-9\]\{9\}"/)
    assert.match(html, /inputMode="numeric"/)
    assert.match(html, /autoComplete="tel-national"/)
    assert.equal(html.match(/<input /g).length, 1, 'the closed picker adds no second field')
  }
  const abroad = renderToString(createElement(PhoneField, { country: 'Singapore' }))
  assert.match(abroad, /aria-label="Country code, not chosen"/)
  assert.match(abroad, /Mobile number with country code/)
  assert.match(abroad, /pattern="\\\+\[1-9\]\[0-9\]\{7,14\}"/)
  assert.match(abroad, /placeholder="\+6591234567"/, 'the placeholder is an example, not a prompt')
  assert.match(renderToString(createElement(PhoneField, { country: 'India' })), /class="ks-field-hint">10 digits, after the fixed \+91</,
    'the hint carries the +91 to screen readers')
  assert.equal(fullPhone('9876543210', '91'), '+919876543210')
  assert.equal(fullPhone('7700900123', '44'), '+447700900123')
  assert.equal(fullPhone('+6591234567'), '+6591234567', 'an international number is sent as typed')
  assert.equal(fullPhone('', '91'), '', 'an empty optional number stays empty')
})

test('a national number drops its separators, a typed country code and one trunk 0', async () => {
  const { cleanNationalNumber } = await vite.ssrLoadModule('/src/components/PhoneField.tsx')
  assert.equal(cleanNationalNumber('07700 900123', '44', 'GB'), '7700900123')
  assert.equal(cleanNationalNumber('0044 7700 900123', '44', 'GB'), '7700900123')
  assert.equal(cleanNationalNumber('+44 (0)7700 900123', '44', 'GB'), '7700900123')
  assert.equal(cleanNationalNumber('+1 (415) 555-0123', '1', 'US'), '4155550123')
  assert.equal(cleanNationalNumber('+39 06 1234 5678', '39', 'IT'), '0612345678', 'Italy keeps its leading 0')
})

test('the national number fits a full number of 8 to 15 digits around the dialling code', async () => {
  const { nationalLength } = await vite.ssrLoadModule('/src/components/PhoneField.tsx')
  assert.deepEqual(nationalLength('1'), { min: 7, max: 14 })
  assert.deepEqual(nationalLength('971'), { min: 5, max: 12 })
})

test('the phone field shows each country\'s dialling code, and the international field without one', async () => {
  const { PhoneField } = await vite.ssrLoadModule('/src/components/PhoneField.tsx')
  const { loadCountries } = await vite.ssrLoadModule('/src/data/countries.ts')
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ data: [
    { name: 'India', code: 'IN', dial: '91' }, { name: 'United Kingdom', code: 'GB', dial: '44' }, { name: 'Bouvet Island', code: 'BV' },
  ] }))
  try { await loadCountries() } finally { globalThis.fetch = realFetch }
  const uk = renderToString(createElement(PhoneField, { country: 'United Kingdom' }))
  assert.match(uk, /aria-label="Country code, United Kingdom \+44"/)
  assert.match(uk, /pattern="\[0-9\]\{6,13\}"/)
  assert.match(uk, /class="ks-field-hint">Digits after the fixed \+44</)
  assert.match(uk, /data-dial="44"/)
  assert.doesNotMatch(uk, /with country code/)
  assert.match(renderToString(createElement(PhoneField, { country: 'India' })), /Country code, India \+91/)
  const bouvet = renderToString(createElement(PhoneField, { country: 'Bouvet Island' }))
  assert.match(bouvet, /Country code, not chosen/)
  assert.match(bouvet, /Mobile number with country code/)
})

test('while the security check has not passed, a polite line under it says why "Send enquiry" waits', async () => {
  const { CaptchaStatus } = await vite.ssrLoadModule('/src/components/LoginCaptcha.tsx')
  const onRetry = () => {}
  const waiting = renderToString(createElement(CaptchaStatus, { ready: false, failed: false, onRetry }))
  assert.match(waiting, /role="status" class="ks-captcha-status ks-field-hint">Waiting for the security check…<\/p>/)
  const failed = renderToString(createElement(CaptchaStatus, { ready: false, failed: true, onRetry }))
  // One message, with an in-place retry (a refresh would lose what was typed) and the shop's number.
  assert.match(failed, /role="status" class="ks-captcha-status ks-field-error"><span>The security check didn’t load\.(<!-- -->)? <button type="button">Try again<\/button>, or call the shop on <a href="tel:[^"]+">7603-945699<\/a>\./)
  assert.doesNotMatch(failed, /refresh/i)
  const passed = renderToString(createElement(CaptchaStatus, { ready: true, failed: false, onRetry }))
  assert.match(passed, /role="status" class="ks-captcha-status ks-field-hint"><\/p>/, 'the region stays, empty, so the next change is announced')
  // A box Cloudflare wants ticked says so; "Waiting" there kept people waiting for minutes.
  const tick = renderToString(createElement(CaptchaStatus, { ready: false, failed: false, tick: true, onRetry }))
  assert.match(tick, /role="status" class="ks-captcha-status ks-field-hint">Tick the box above to continue\.<\/p>/)
})

// A stand-in for the browser's localStorage and fetch while one announcement test runs.
async function withBrowser({ stored, respond }, run) {
  const items = new Map(stored === undefined ? [] : [['kanagadhara.announcements.v1', stored]])
  const requests = []
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const realFetch = globalThis.fetch
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => items.get(key) ?? null, setItem: (key, value) => items.set(key, String(value)) } })
  globalThis.fetch = async (url, init = {}) => { requests.push({ url, ...init }); return respond(url, init) }
  try { return await run({ items, requests }) } finally {
    if (saved) Object.defineProperty(globalThis, 'localStorage', saved)
    else delete globalThis.localStorage
    globalThis.fetch = realFetch
  }
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

test('the announcement bar shows saved messages as plain text, the first in bold', async () => {
  const client = await vite.ssrLoadModule('/src/data/announcementClient.ts')
  const { defaultAnnouncements } = await vite.ssrLoadModule('/shared/announcements.ts')
  const saved = ['<b>hi</b>', 'Diwali boxes are here']
  await withBrowser({ stored: JSON.stringify(saved), respond: () => json(200, { data: { messages: ['Fresh today', 'Open till 9'] } }) }, async ({ items }) => {
    const shown = client.storedAnnouncements()
    assert.deepEqual(shown, saved, 'the last list this browser saw, before the API answers')
    const html = renderToString(createElement(announcements.AnnouncementBar, { messages: shown }))
    assert.match(html, /<strong>&lt;b&gt;hi&lt;\/b&gt;<\/strong>/)
    assert.match(html, /<p class="sr-only">&lt;b&gt;hi&lt;\/b&gt; • Diwali boxes are here<\/p>/)
    assert.doesNotMatch(html, /<b>hi<\/b>/)
    assert.deepEqual(await client.fetchAnnouncements(), ['Fresh today', 'Open till 9'])
    assert.equal(items.get('kanagadhara.announcements.v1'), '["Fresh today","Open till 9"]', 'kept for the next page load')
  })
  // A stored copy the server would refuse is ignored; a bad API answer changes nothing.
  for (const stored of [undefined, 'not json', '[]', JSON.stringify(Array(9).fill('Sweet')), '[1]', JSON.stringify(['x'.repeat(91)]), JSON.stringify(['one\ntwo'])]) {
    await withBrowser({ stored, respond: () => json(200, { data: { messages: ['<b>', 7] } }) }, async ({ items }) => {
      assert.deepEqual(client.storedAnnouncements(), [...defaultAnnouncements], `stored ${stored}`)
      await assert.rejects(client.fetchAnnouncements())
      assert.equal(items.get('kanagadhara.announcements.v1'), stored)
    })
  }
  assert.equal(defaultAnnouncements[0], 'Delivery All Over India')
})

test('the announcement editor keeps to the limits, and a stale save is reported, not written', async () => {
  const client = await vite.ssrLoadModule('/src/data/announcementClient.ts')
  const { AnnouncementEditor } = await vite.ssrLoadModule('/src/pages/AdminAnnouncements.tsx')
  assert.equal(client.announcementProblem('  Fresh today  '), '')
  assert.equal(client.announcementProblem('🪔'.repeat(90)), '', '90 characters, counted as the server counts them')
  assert.match(client.announcementProblem('x'.repeat(91)), /90 characters \(it has 91\)/)
  assert.match(client.announcementProblem('   '), /Enter the message/)
  assert.match(client.announcementProblem('one\ntwo'), /one line/)
  assert.match(client.announcementProblem('tab\there'), /one line/)
  // As the server refuses them: the Unicode line and paragraph separators, and a lone surrogate.
  for (const code of [0x2028, 0x2029, 0xd800]) {
    assert.match(client.announcementProblem('a' + String.fromCharCode(code) + 'b'), /one line/, 'U+' + code.toString(16))
  }

  const editor = messages => renderToString(createElement(AnnouncementEditor, { initial: { messages, version: 3, updatedAt: null }, csrfToken: 'csrf-1', reload() {} }))
  const full = editor(Array.from({ length: 8 }, (_, n) => 'Message ' + n))
  assert.match(full, /<button type="button" class="ks-admin-edit" id="announcement-add" disabled="">/, 'no ninth message')
  assert.match(full, /Shown on every page, in this order\. The first message is bold\./)
  assert.match(full, /9 \/ (<!-- -->)?90(<!-- -->)? characters/)
  const one = editor(['Only one'])
  assert.match(one, /class="ks-admin-edit ks-admin-remove" disabled=""/, 'the last message cannot be removed')
  assert.match(one, /id="announcement-0-up" disabled=""/)
  assert.doesNotMatch(one, /id="announcement-add" disabled/)

  const saved = { messages: ['Fresh today'], version: 4, updatedAt: '2026-12-07T09:00:00.000Z' }
  await withBrowser({ respond: () => json(200, { data: saved }) }, async ({ items, requests }) => {
    assert.deepEqual(await client.saveAnnouncements(['Fresh today'], 3, 'csrf-1'), saved)
    const [request] = requests
    assert.equal(request.url, '/api/v1/admin/announcements')
    assert.equal(request.method, 'PUT')
    assert.equal(request.headers['X-CSRF-Token'], 'csrf-1')
    assert.equal(request.headers['X-SKS-Auth'], '1')
    assert.deepEqual(JSON.parse(request.body), { messages: ['Fresh today'], version: 3 })
    assert.equal(items.get('kanagadhara.announcements.v1'), '["Fresh today"]')
  })
  await withBrowser({ respond: () => json(409, { error: { code: 'ANNOUNCEMENTS_CHANGED', message: 'Changed.' } }) }, async ({ items }) => {
    assert.equal(await client.saveAnnouncements(['Mine'], 3, 'csrf-1'), 'changed')
    assert.equal(items.size, 0, 'nothing is stored after a stale save')
  })
  await withBrowser({ respond: () => json(400, { error: { code: 'INVALID_INPUT', message: 'Check the messages.' } }) }, async () => {
    await assert.rejects(client.saveAnnouncements(['x'], 3, 'csrf-1'), /Check the messages\./)
  })
})

test('the new order message box: the saved number, what it says when WhatsApp is off, and what a save sends', async () => {
  const { OrderAlertForm, saveOrderAlert, savedLine } = await vite.ssrLoadModule('/src/pages/AdminOrderAlert.tsx')
  const box = initial => renderToString(createElement(OrderAlertForm, { initial, csrfToken: 'csrf-1', reload() {} }))
  const on = box({ phone: '+919876543210', version: 3, whatsappOn: true })
  assert.match(on, /<label for="([^"]+)">WhatsApp number<\/label>.*<span class="ks-field-prefix">\+91<\/span><input [^>]*id="\1"[^>]* value="9876543210"/)
  assert.doesNotMatch(on, /This starts when|required/)
  // Folded while a number is saved (it is set once, the page is opened daily), open while there is none. The heading is the summary.
  assert.match(on, /^<details><summary><h2 id="order-alert-title">New order message: \+91 98765 43210<\/h2><\/summary>/)
  assert.match(box({ phone: null, version: 0, whatsappOn: true }), /^<details open=""><summary><h2 id="order-alert-title">New order message: no number yet<\/h2><\/summary>/)
  assert.match(box({ phone: null, version: 0, whatsappOn: false }), /This starts when WhatsApp is on\./)
  assert.equal(savedLine('+919876543210'), 'Saved. New orders go to +91 98765 43210.')
  assert.equal(savedLine(null), 'Saved. No message is sent for new orders.')

  const saved = { phone: '+919876543210', version: 4, whatsappOn: true }
  await withBrowser({ respond: () => json(200, { data: saved }) }, async ({ requests }) => {
    assert.deepEqual(await saveOrderAlert('9876543210', 3, 'csrf-1'), saved)
    await saveOrderAlert('', 4, 'csrf-1')
    assert.deepEqual(requests.map(({ url, method, body }) => [url, method, JSON.parse(body)]), [
      ['/api/v1/admin/order-alert', 'PUT', { phone: '+919876543210', version: 3 }], ['/api/v1/admin/order-alert', 'PUT', { phone: null, version: 4 }]])
    assert.deepEqual([requests[0].headers['X-CSRF-Token'], requests[0].headers['X-SKS-Auth']], ['csrf-1', '1'])
  })
  await withBrowser({ respond: () => json(409, { error: { code: 'ORDER_ALERT_CHANGED', message: 'Changed.' } }) }, async () => {
    assert.equal(await saveOrderAlert('9876543210', 3, 'csrf-1'), 'changed')
  })
  await withBrowser({ respond: () => json(400, { error: { code: 'INVALID_INPUT', message: 'Enter a 10-digit Indian mobile number.' } }) }, async () => {
    await assert.rejects(saveOrderAlert('123', 3, 'csrf-1'), /10-digit/)
  })
})

test('for 70 s after an admin saves, that browser shows the list it saved instead of the CDN copy from before', async () => {
  const client = await vite.ssrLoadModule('/src/data/announcementClient.ts')
  const saved = { messages: ['Fresh today'], version: 4, updatedAt: '2026-12-07T09:00:00.000Z' }
  // The public route answers with the list from before the save, as Vercel's CDN does for up to a minute.
  await withBrowser({ respond: url => json(200, { data: url.includes('/admin/') ? saved : { messages: ['Old news'] } }) }, async ({ items, requests }) => {
    assert.deepEqual(await client.fetchAnnouncements(), ['Old news'], 'a shopper who saved nothing reads the public list')
    await client.saveAnnouncements(['Fresh today'], 3, 'csrf-1')
    const before = requests.length
    assert.deepEqual(await client.fetchAnnouncements(), ['Fresh today'], 'the saved list, not the cached one')
    assert.equal(requests.length, before, 'no request reaches the cached route')
    items.set('kanagadhara.announcements.saved-at', String(Date.now() - 71_000))
    assert.deepEqual(await client.fetchAnnouncements(), ['Old news'], 'after 70 s the public route is read again')
    assert.ok(requests.every(request => request.cache === undefined || request.url.includes('/admin/')), 'public reads use the normal cache')
  })
})

test('the storefront reads products, categories and offers through the normal cache; admin reads stay uncached', async () => {
  const catalog = await vite.ssrLoadModule('/src/data/catalogClient.ts')
  const offers = await vite.ssrLoadModule('/src/data/specialOfferClient.ts')
  await withBrowser({ respond: () => json(200, { data: [], nextCursor: null }) }, async ({ requests }) => {
    const signal = new AbortController().signal
    await catalog.fetchCatalog(signal)
    await catalog.fetchCatalogCategories(signal)
    await offers.fetchSpecialOffers(signal)
    // no-store makes the browser send Pragma: no-cache, and Vercel's CDN then waits for the API instead of its copy.
    assert.deepEqual(requests.map(request => [request.url.split('?')[0], request.cache]),
      [['/api/v1/products', undefined], ['/api/v1/categories', undefined], ['/api/v1/special-offers', undefined]])
    requests.length = 0
    await catalog.fetchCatalog(signal, '/api/v1/admin/products')
    await offers.fetchAdminSpecialOffers(signal)
    assert.deepEqual(requests.map(request => request.cache), ['no-store', 'no-store'])
    requests.length = 0
    // After an admin change: past the browser cache, and the fresh copy is stored for the next page load.
    await catalog.fetchCatalog(signal, undefined, false, 'reload')
    await catalog.fetchCatalogCategories(signal, 'reload')
    await offers.fetchSpecialOffers(signal, 'reload')
    assert.deepEqual(requests.map(request => request.cache), ['reload', 'reload', 'reload'])
  })
})

test('an admin change in this browser or another tab aborts a running storefront load and reloads past the browser cache', async () => {
  const catalog = await vite.ssrLoadModule('/src/data/catalogClient.ts')
  const saved = { window: globalThis.window, document: globalThis.document }
  globalThis.window = Object.assign(new EventTarget(), { setInterval: () => 0, clearInterval: () => {} })
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  try {
    const loads = []
    const stop = catalog.watchStorefront((signal, cache) => new Promise(resolve => loads.push({ signal, cache, resolve })))
    assert.equal(loads[0].cache, undefined, 'the page load uses the normal cache')
    window.dispatchEvent(new Event('focus'))
    assert.equal(loads.length, 1, 'a focus during the load neither starts another')
    assert.equal(loads[0].signal.aborted, false, 'nor aborts it')
    window.dispatchEvent(new Event('kanagadhara.catalog.changed'))
    assert.equal(loads[0].signal.aborted, true, 'the change aborts the running load')
    assert.deepEqual(loads.slice(1).map(load => load.cache), ['reload'], 'and starts exactly one reload')
    window.dispatchEvent(Object.assign(new Event('storage'), { key: 'kanagadhara.catalog.changed' }))
    assert.equal(loads[1].signal.aborted, true, 'a change from another tab does the same')
    assert.deepEqual(loads.slice(2).map(load => load.cache), ['reload'])
    window.dispatchEvent(Object.assign(new Event('storage'), { key: 'kanagadhara.cart' }))
    assert.equal(loads.length, 3, 'other storage keys are ignored')
    stop()
  } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[name]; else globalThis[name] = value }
  }
})

test('a focus or visibility change while the storefront data is loading lets that load finish instead of restarting it', async () => {
  const catalog = await vite.ssrLoadModule('/src/data/catalogClient.ts')
  const saved = { window: globalThis.window, document: globalThis.document }
  globalThis.window = Object.assign(new EventTarget(), { setInterval: () => 0, clearInterval: () => {} })
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  try {
    const loads = []
    const stop = catalog.watchStorefront(signal => new Promise(resolve => loads.push({ signal, resolve })))
    assert.equal(loads.length, 1, 'it loads at once')
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
    assert.equal(loads.length, 1, 'the focus right after load does not start a second request')
    assert.equal(loads[0].signal.aborted, false, 'nor abort the first')
    loads[0].resolve()
    await new Promise(resolve => setTimeout(resolve))
    window.dispatchEvent(new Event('focus'))
    assert.equal(loads.length, 1, 'a focus just after the data arrived does not load it again')
    window.dispatchEvent(new Event('kanagadhara.catalog.changed'))
    assert.equal(loads.length, 2, 'an admin change in this browser refreshes at once')
    loads[1].resolve()
    await new Promise(resolve => setTimeout(resolve))
    const now = Date.now
    Date.now = () => now() + 11_000
    try { window.dispatchEvent(new Event('focus')) } finally { Date.now = now }
    assert.equal(loads.length, 3, 'coming back to the tab later refreshes')
    stop()
    assert.equal(loads[2].signal.aborted, true, 'leaving the page stops the running load')
    window.dispatchEvent(new Event('kanagadhara.catalog.changed'))
    assert.equal(loads.length, 3, 'and listens no more')
  } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[name]; else globalThis[name] = value }
  }
})

test('when React takes over from the startup loader, the ring carries on and a finished entrance does not play again', () => {
  // Stand-ins for the browser's CSS animations: name, pseudo-element, element class, time so far and end time.
  class CSSAnimation {
    constructor(animationName, pseudoElement, className, currentTime, endTime) {
      Object.assign(this, { animationName, currentTime, finished: false })
      this.effect = { pseudoElement, target: { className }, getComputedTiming: () => ({ endTime }) }
    }
    finish() { this.finished = true; this.currentTime = this.effect.getComputedTiming().endTime }
  }
  globalThis.CSSAnimation = CSSAnimation
  try {
    // 900 ms in: the logo and line entrances have finished, so the browser no longer lists them; ring and glow run on.
    const startup = [new CSSAnimation('tl-spin', '::after', 'tl__logo', 900, Infinity), new CSSAnimation('tl-glow', '::before', 'tl__logo', 900, Infinity)]
    const own = {
      spin: new CSSAnimation('tl-spin', '::after', 'tl__logo', 0, Infinity), glow: new CSSAnimation('tl-glow', '::before', 'tl__logo', 0, Infinity),
      logo: new CSSAnimation('tl-logo-in', null, 'tl__logo', 0, 400), line: new CSSAnimation('tl-line-in', null, 'tl__message', 0, 500),
    }
    loading.carryOnAnimations(startup, Object.values(own))
    assert.equal(own.spin.currentTime, 900, 'the ring keeps its place')
    assert.equal(own.glow.currentTime, 900)
    assert.ok(own.logo.finished && own.line.finished, 'the logo and line stay shown instead of fading in again')

    // 200 ms in: the logo entrance is still running there, so it continues here from the same point.
    const early = new CSSAnimation('tl-logo-in', null, 'tl__logo', 0, 400)
    loading.carryOnAnimations([new CSSAnimation('tl-logo-in', null, 'tl__logo', 200, 400)], [early])
    assert.equal(early.currentTime, 200)
    assert.equal(early.finished, false)
  } finally { delete globalThis.CSSAnimation }

  // An in-app browser (Instagram, WhatsApp) without CSSAnimation skips the carry-over instead of failing the first render.
  const animation = { currentTime: 0, effect: null }
  assert.doesNotThrow(() => loading.carryOnAnimations([{ currentTime: 500, effect: null }], [animation]))
  assert.equal(animation.currentTime, 0)
})

// The WhatsApp box belongs to the PostgreSQL checkout, so these tests load the checkout as that build does.
async function postgresCheckout(run, path = '/src/pages/CustomerCommerce.tsx') {
  process.env.VITE_POSTGRES_CHECKOUT = '1'
  const server = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { resolve: { externalConditions: ['node', 'module-sync'] } },
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
  })
  // The checkout reads the host name when it loads, and listens for sign-out.
  const heard = {}
  globalThis.window = { location: { hostname: 'localhost' }, addEventListener: (type, handler) => { heard[type] = handler } }
  try {
    const commerce = await server.ssrLoadModule(path).finally(() => { delete globalThis.window })
    return await run(commerce, heard)
  } finally {
    delete process.env.VITE_POSTGRES_CHECKOUT
    await server.close()
  }
}
const bagLine = { product: { id: 7, name: 'Mysore Pak', prices: { '250g': 180 } }, weight: '250g', quantity: 2 }

// The e-mail order button is from before online payment: with payment in the build it only sends buyers away.
test('the bag shows only the checkout button when online payment is on', async () => {
  const drawer = module => renderToString(createElement(MemoryRouter, null, createElement(module.CartDrawer, {
    standalone: true, cart: [bagLine], cartCount: 2, cartTotal: 360, onClose() {}, onUpdateQuantity() {}, onBrowse() {},
  })))
  const off = drawer(shopping)
  assert.match(off, /Review checkout/)
  assert.match(off, /The shop will confirm availability, pricing, and delivery\./)
  assert.match(off, /Email your order inquiry/)
  const on = await postgresCheckout(drawer, '/src/components/ShoppingOverlays.tsx')
  assert.match(on, /Review checkout/)
  assert.doesNotMatch(on, /order inquiry|will confirm availability|Online payment opens|mailto:/)
  // The build setting is read directly, so the payment code stays out of the main script.
  assert.doesNotMatch(readFileSync(new URL('../src/components/ShoppingOverlays.tsx', import.meta.url), 'utf8'), /PostgresCheckoutPayment/)
})

test('what was typed at checkout comes back for the same session only', () => postgresCheckout(({ CustomerCheckout, keepTyped, forgetTyped }, heard) => {
  const render = csrfToken => renderToString(createElement(MemoryRouter, null, createElement(CustomerCheckout, {
    cart: [bagLine], cartTotal: 360, profile: { details: { name: 'Saved Name' }, csrfToken },
  })))
  keepTyped({ csrfToken: 'token', address: { name: 'Typed Name', street: '1 Typed Street', city: 'Chennai', state: 'Tamil Nadu', pin: '600001' },
    area: '', label: '', contact: '9876543210', email: 'typed@example.invalid', gift: false, message: '' })
  for (const value of ['Typed Name', '1 Typed Street', '9876543210', 'typed@example.invalid']) assert.ok(render('token').includes(`value="${value}"`), value)
  assert.doesNotMatch(render('other'), /Typed Name|9876543210|typed@example/, 'another session never sees it')
  assert.match(render('other'), /value="Saved Name"/)
  forgetTyped()
  assert.doesNotMatch(render('token'), /Typed Name/)
  keepTyped({ csrfToken: 'token', address: { name: 'Typed Name', street: '', city: '', state: '', pin: '' }, area: '', label: '', contact: '', email: '', gift: false, message: '' })
  heard['sks-session-ended']()
  assert.doesNotMatch(render('token'), /Typed Name/, 'signing out drops it')
  assert.doesNotMatch(readFileSync(new URL('../src/pages/CustomerCommerce.tsx', import.meta.url), 'utf8'), /(local|session)Storage[^\n]*typed/i, 'memory only')
}))

test('the WhatsApp box shows only while the server offers it, unticked, with its name and hint', () => postgresCheckout(({ CustomerCheckout }) => {
  const checkout = profile => renderToString(createElement(MemoryRouter, null, createElement(CustomerCheckout, {
    cart: [bagLine], cartTotal: 360, profile: { details: {}, csrfToken: 'token', ...profile },
  })))
  for (const html of [checkout({}), checkout({ whatsappOrderMessages: false })]) assert.doesNotMatch(html, /WhatsApp/)
  const html = checkout({ whatsappOrderMessages: true })
  const box = html.match(/<input[^>]*name="whatsapp-opt-in"[^>]*>/)?.[0]
  assert.ok(box, 'the box is shown')
  assert.match(box, /type="checkbox"/)
  assert.doesNotMatch(box, /checked/, 'never ticked for the customer')
  const label = html.match(/<label[^>]*>((?:(?!<\/label>).)*name="whatsapp-opt-in"(?:(?!<\/label>).)*)<\/label>/)?.[1]
  assert.match(label?.replace(/<[^>]+>/g, '') ?? '', /^This is my WhatsApp number\. Send my order confirmation, delivery charge link and order updates here\.$/, 'its accessible name')
  const hint = box.match(/aria-describedby="([^"]+)"/)?.[1]
  assert.match(html, new RegExp(`id="${hint}"[^>]*>Only messages about this order, from Sri Kanagadhara Sweets.<`), 'the hint is read with it')
  assert.ok(html.indexOf('name="contact"') < html.indexOf('name="whatsapp-opt-in"'), 'it follows the contact number')
}))

test('the order always carries the WhatsApp choice as a boolean', () => postgresCheckout(({ orderInput }) => {
  const customer = { recipient: 'Asha', contact: '+919000000000', street: '1 Main Road', country: 'India', city: 'Chennai', state: 'Tamil Nadu' }
  const delivery = { date: '2026-12-12', slotId: 'slot-1' }
  const ticked = orderInput(customer, '600001', delivery, [bagLine], true)
  assert.deepEqual(ticked, { address: { ...customer, pincode: '600001' }, date: '2026-12-12', slotId: 'slot-1',
    items: [{ sku: 'KS-7-250g', quantity: 2 }], whatsappOptIn: true })
  assert.equal(orderInput(customer, '600001', delivery, [bagLine], false).whatsappOptIn, false, 'sent as false, not left out')
  // A gift goes to someone else's number: the order never asks for WhatsApp, even with the box ticked earlier.
  for (const giftMessage of ['Happy Deepavali', '']) {
    assert.equal(orderInput({ ...customer, giftMessage }, '600001', delivery, [bagLine], true).whatsappOptIn, false, `gift message ${JSON.stringify(giftMessage)}`)
  }
}))

test('the WhatsApp box is hidden for a gift, and its choice is dropped', () => postgresCheckout(({ WhatsAppOptIn }) => {
  const box = props => renderToString(createElement(WhatsAppOptIn, { offered: true, gift: false, checked: false, change: () => {}, ...props }))
  assert.match(box({}), /name="whatsapp-opt-in"/)
  assert.equal(box({ gift: true }), '', 'a gift order shows no box')
  assert.equal(box({ gift: true, checked: true }), '', 'a box ticked before the gift is not shown either')
  assert.equal(box({ offered: false }), '', 'the server does not offer it')
}))

test('the privacy page names WhatsApp (Meta Platforms) for customers who tick the box', async () => {
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  const [, text] = topics.privacy.entries.find(([title]) => /WhatsApp/.test(title)) ?? []
  assert.match(text ?? '', /tick a WhatsApp box/)
  assert.match(text, /WhatsApp \(Meta Platforms\)/)
  assert.match(text, /receives your phone number, your first name and the order or request details/, 'everything the message carries')
  assert.match(text, /nothing else/)
})

test('the cookie policy names the database Firebase keeps after a sign-in starts, which Essential only leaves', async () => {
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  const [, text] = topics.cookies.entries.find(([title]) => title === 'Sign-in and services in their own windows') ?? []
  assert.match(text ?? '', /^Sign-in is kept in the open page’s memory, not in browser storage\. /, 'the earlier statements stay')
  assert.match(text, /IndexedDB database named firebase-heartbeat-database/)
  assert.match(text, /only dates and Firebase library versions, no personal details/)
  assert.match(text, /even after Essential only/)
  assert.match(text, /policies\.google\.com\/privacy, cloudflare\.com\/turnstile-privacy-policy and razorpay\.com\/privacy\.$/)
})

test('the payment success page says the confirmation goes to WhatsApp only for a customer who opted in', () => postgresCheckout(({ PaymentSuccessful }) => {
  const success = whatsApp => renderToString(createElement(MemoryRouter, null, createElement(PaymentSuccessful, { reference: 'order-1', amount: 36000, whatsApp })))
  assert.match(success(true), /<p>We’ll send your confirmation on WhatsApp.<\/p>/)
  assert.doesNotMatch(success(false), /WhatsApp/)
}))

test('the Seasonal Fruits picture comes from the storefront bundle; other category pictures still map to Cloudinary', async () => {
  const catalog = await vite.ssrLoadModule('/src/data/catalogClient.ts')
  const data = [{ name: 'Seasonal Fruits', slug: 'seasonal-fruits', image: '/brand/seasonal-fruits.webp' }, { name: 'Gift Boxes', slug: 'gift-boxes', image: '/brand/sweetbox.webp' }]
  await withBrowser({ respond: () => json(200, { data }) }, async () => {
    const [fruits, boxes] = await catalog.fetchCatalogCategories(new AbortController().signal)
    assert.match(fruits.image, /assets\/seasonal-fruits.*\.webp$/)
    assert.match(boxes.image, /^https:\/\/res\.cloudinary\.com\//)
  })
})

test('picture lookups treat names like "constructor" as plain keys', async () => {
  const { cloudinaryMedia } = await vite.ssrLoadModule('/shared/cloudinaryMedia.ts')
  const { categoryImage } = await vite.ssrLoadModule('/src/data/catalogClient.ts')
  for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.equal(cloudinaryMedia(key), key)
    assert.equal(categoryImage(key), key)
  }
  assert.match(categoryImage('/brand/seasonal-fruits.webp'), /seasonal-fruits.*\.webp$/)
})

test('the category dialogs label every control and offer pictures only where the server keeps them', async () => {
  const { CategoryEditor, CategoryDelete } = await vite.ssrLoadModule('/src/pages/AdminPage.tsx')
  const row = { name: 'Ghee Sweets', slug: 'ghee-sweets', image: 'https://res.cloudinary.com/fixture/image/upload/v1/ghee.webp', customImage: true }
  const editor = props => renderToString(createElement(CategoryEditor,
    { row, persistent: true, csrfToken: 'csrf-1', taken: () => false, close() {}, saved() {}, ...props }))
  const custom = editor({})
  // The shop's picture, at thumbnail size.
  assert.match(custom, /<img class="ks-admin-category-photo" src="https:\/\/res\.cloudinary\.com\/fixture\/image\/upload\/c_limit,w_160\/q_auto\/f_auto\/v1\/ghee\.webp" alt="Current picture for Ghee Sweets"\/>/)
  assert.match(custom, /<label for="([^"]+)">Choose a picture<\/label>.*<input[^>]*name="imageFile"[^>]*type="file"[^>]*accept="image\/jpeg,image\/png,image\/webp"[^>]*id="\1"/s)
  assert.match(custom, /<label class="ks-admin-checkbox"><input[^>]*name="removeImage"[^>]*type="checkbox"[^>]*\/> Remove picture<\/label>/)
  assert.match(custom, /JPEG, PNG or WebP, up to 2 MB/)
  assert.match(custom, /<button type="submit" class="ks-admin-primary" aria-busy="false">Save category<\/button>/)
  assert.doesNotMatch(editor({ row: { ...row, customImage: false } }), /Remove picture/, 'nothing to remove without an admin picture')
  assert.doesNotMatch(editor({ row: null }), /Current picture/, 'a new category has no picture yet')
  assert.match(editor({ row: null }), /name="imageFile"/)
  const preview = editor({ persistent: false })
  assert.doesNotMatch(preview, /imageFile|Remove picture|Current picture/, 'the preview keeps no pictures')
  assert.match(preview, /Save preview changes/)

  const remove = renderToString(createElement(CategoryDelete, { row, csrfToken: 'csrf-1', close() {}, deleted() {} }))
  assert.match(remove, /Delete Ghee Sweets\? Shoppers won(’|&#x27;|')t see this category any more\. You can bring it back by adding the same name again\./)
  assert.match(remove, /<button type="button" class="ks-admin-primary" aria-busy="false">Delete category<\/button>/)
  assert.match(remove, /<button type="button" class="ks-admin-edit">Cancel<\/button>/)
})

test('a sign-in button waits for the security check on the customer page too, and dev (no site key) signs in as before', () => {
  const key = { siteKey: 'site-key' }
  assert.equal(gate.signInAllowed({ admin: false, config: null, unavailable: false, ticked: false }), false, 'config not loaded yet')
  assert.equal(gate.signInAllowed({ admin: false, config: key, unavailable: false, ticked: false }), false, 'box not ticked')
  assert.equal(gate.signInAllowed({ admin: false, config: key, unavailable: false, ticked: true }), true)
  assert.equal(gate.signInAllowed({ admin: false, config: { siteKey: null }, unavailable: false, ticked: false }), true, 'dev: no key, no check')
  assert.equal(gate.signInAllowed({ admin: true, config: { siteKey: null }, unavailable: false, ticked: true }), false, 'the admin page never skips it')
  assert.equal(gate.signInAllowed({ admin: false, config: null, unavailable: true, ticked: false }), false, 'the check could not be fetched')
})

test('email sign-in shows only on the customer page with the build flag set to 1', () => {
  assert.equal(gate.emailSignInOn(false, '1'), true)
  for (const flag of [undefined, '', '0', 'true']) assert.equal(gate.emailSignInOn(false, flag), false, String(flag))
  assert.equal(gate.emailSignInOn(true, '1'), false, 'never on the admin page')
})

test('each Firebase email error gets the agreed message, and the Google one points to the password form', () => {
  const say = code => gate.emailSignInMessage('auth/' + code)
  for (const code of ['invalid-credential', 'wrong-password', 'user-not-found']) assert.equal(say(code), 'Email or password is wrong.', code)
  assert.equal(say('email-already-in-use'), 'This email already has an account. Sign in, use Continue with Google, or reset your password.')
  assert.equal(say('weak-password'), 'Choose a stronger password: at least 8 characters.')
  assert.equal(say('too-many-requests'), 'Too many tries. Wait a few minutes or reset your password.')
  assert.equal(say('operation-not-allowed'), 'Email sign-in is unavailable right now. Use Continue with Google.')
  assert.equal(say('invalid-email'), 'Enter a valid email address.')
  assert.equal(say('user-disabled'), 'This account can’t sign in. Please contact the shop.')
  assert.equal(say('network-request-failed'), 'Firebase could not be reached. Check your internet connection and try again.')
  assert.equal(say('account-exists-with-different-credential'), 'This email signs in with a password. Use the email form below.')
  assert.equal(say('something-new'), null, 'an unknown code falls back to the page’s own text')
  assert.equal(gate.emailSignInMessage(undefined), null)
})

test('the verification link returns to /account with only the next step, never the email', () => {
  assert.equal(gate.verifyReturnUrl('https://shop.example', null), 'https://shop.example/account')
  assert.equal(gate.verifyReturnUrl('https://shop.example', 'checkout'), 'https://shop.example/account?next=checkout')
  assert.equal(gate.verifyReturnUrl('https://shop.example', 'orders'), 'https://shop.example/account?next=orders')
  assert.equal(gate.verifyReturnUrl('https://shop.example', 'https://evil.example'), 'https://shop.example/account', 'only the known steps pass')
})

test('"Send the email again" waits 60 seconds after the last email', () => {
  assert.equal(gate.resendWaitSeconds(1000, 1000), 60)
  assert.equal(gate.resendWaitSeconds(1000, 1000 + 59_001), 1)
  assert.equal(gate.resendWaitSeconds(1000, 1000 + 60_000), 0)
  assert.equal(gate.resendWaitSeconds(1000, 1000 + 90_000), 0)
})

test('the email form has labelled, typed, bounded fields and the three actions', () => {
  const html = renderToString(createElement(emailSignIn.default, {
    busy: false, allowed: true, next: null, auth: () => ({}), establish: async () => {}, authenticate: async () => {}, holdIdentity: () => {}, signOutNow: async () => {},
  }))
  assert.match(html, /<label for="[^"]+">Email<span class="ks-field-star" aria-hidden="true">\*<\/span><\/label>/)
  assert.match(html, /<input[^>]*name="email"[^>]*>/)
  const email = html.match(/<input[^>]*name="email"[^>]*>/)[0].toLowerCase()
  for (const part of ['type="email"', 'autocomplete="email"', 'inputmode="email"', 'autocapitalize="none"', 'spellcheck="false"', 'maxlength="254"', 'required=""']) assert.ok(email.includes(part), part + ' on the email field: ' + email)
  const password = html.match(/<input[^>]*name="password"[^>]*>/)[0].toLowerCase()
  for (const part of ['type="password"', 'autocomplete="current-password"', 'maxlength="128"', 'required=""']) assert.ok(password.includes(part), part + ' on the password field: ' + password)
  assert.match(html, /<button type="button"[^>]*aria-controls="[^"]+"[^>]*aria-pressed="false"[^>]*>Show password<\/button>/, 'show/hide button')
  for (const text of ['>or<', '>Sign in<', '>Create an account<', '>Forgot password?<']) assert.ok(html.includes(text), text)
})

test('the customer asks the security check for its own action, the admin page keeps login', () => {
  assert.equal(gate.signInCaptchaAction(false), 'customer_login')
  assert.equal(gate.signInCaptchaAction(true), 'login')
})

test('the whole sign-in panel is masked from session recording, on the customer and admin pages', async () => {
  const { default: FirebaseAccount } = await vite.ssrLoadModule('/src/pages/FirebaseAccount.tsx')
  for (const [admin, label] of [[false, 'Customer sign-in'], [true, 'Administrator sign-in']]) {
    const html = renderToString(createElement(MemoryRouter, null, createElement(FirebaseAccount, { admin })))
    assert.match(html, new RegExp('<section class="[^"]*" aria-label="' + label + '" data-clarity-mask="True">'), label)
  }
})

test('email links use Firebase’s own page: no in-app code handling, and the continue link carries no email or code', async () => {
  const { readFile } = await import('node:fs/promises')
  const sources = await Promise.all(['src/components/EmailSignIn.tsx', 'src/data/signInGate.ts', 'src/pages/FirebaseAccount.tsx'].map(path => readFile(path, 'utf8')))
  for (const source of sources) assert.doesNotMatch(source, /handleCodeInApp|oobCode|applyActionCode|checkActionCode|verifyPasswordResetCode|confirmPasswordReset|dynamicLinkDomain/)
  const link = new URL(gate.verifyReturnUrl('https://shop.example', 'checkout'))
  assert.deepEqual([link.pathname, [...link.searchParams.keys()]], ['/account', ['next']])
})

test('the privacy text names only Google sign-in, the one way that is on in the real shop', async () => {
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  const words = JSON.stringify(topics.privacy)
  assert.match(words, /Firebase \(Google\) handles sign-in, with your Google account; the shop never sees your Google password\./)
  assert.doesNotMatch(words, /email and a password|hashed/)
})

test('no committed build setting turns email sign-in on: production and Vercel builds ship only the sign-in security check', async () => {
  const { readFile, readdir } = await import('node:fs/promises')
  const files = ['vercel.json', '.env.example', ...(await readdir('.github/workflows')).map(name => '.github/workflows/' + name)]
  for (const path of files) {
    const text = await readFile(path, 'utf8')
    assert.doesNotMatch(text.replace(/^#.*$/gm, ''), /VITE_EMAIL_SIGN_IN/, path + ' must not set VITE_EMAIL_SIGN_IN (only a commented example is allowed)')
  }
})

test('the sign-in heading names the email step: Create an account, Reset your password', () => {
  assert.equal(gate.signInHeading('signin'), 'Sign in')
  assert.equal(gate.signInHeading('create'), 'Create an account')
  assert.equal(gate.signInHeading('forgot'), 'Reset your password')
  assert.equal(gate.signInHeading('check'), 'Sign in')
})

test('a step change moves focus to the heading, except at the start and on the check step (which focuses its own text)', () => {
  for (const [from, to] of [['signin', 'create'], ['signin', 'forgot'], ['create', 'signin'], ['forgot', 'signin'], ['check', 'signin']]) assert.equal(gate.shouldFocusHeading(from, to), true, from + ' to ' + to)
  assert.equal(gate.shouldFocusHeading('signin', 'signin'), false, 'the first render keeps the page where it is')
  assert.equal(gate.shouldFocusHeading('signin', 'check'), false)
})

test('the forgot-password step has no Google button and no "or"; the other steps keep them', () => {
  const props = { busy: false, allowed: false, next: null, auth: () => ({}), establish: async () => {}, authenticate: async () => {}, holdIdentity: () => {}, signOutNow: async () => {}, onStep: () => {},
    above: createElement('button', { type: 'button' }, 'Continue with Google') }
  const forgot = renderToString(createElement(emailSignIn.default, { ...props, startAt: 'forgot' }))
  assert.doesNotMatch(forgot, /Continue with Google/)
  assert.doesNotMatch(forgot, />or</)
  assert.match(forgot, /Send reset link/)
  assert.match(forgot, /Back to sign in/)
  for (const startAt of ['signin', 'create']) {
    const html = renderToString(createElement(emailSignIn.default, { ...props, startAt }))
    assert.match(html, /Continue with Google/, startAt)
    assert.match(html, />or</, startAt)
  }
})

test('Sign in and Create account stay disabled until the security box passes; only the forgot step is free of it', async () => {
  const { readFile } = await import('node:fs/promises')
  const props = { busy: false, next: null, auth: () => ({}), establish: async () => {}, authenticate: async () => {}, holdIdentity: () => {}, signOutNow: async () => {}, onStep: () => {} }
  const submit = (html) => /<button[^>]*type="submit"[^>]*>/.exec(html)?.[0] ?? ''
  for (const startAt of ['signin', 'create']) {
    assert.match(submit(renderToString(createElement(emailSignIn.default, { ...props, startAt, allowed: false }))), /disabled=""/, startAt + ' waits for the box')
    assert.doesNotMatch(submit(renderToString(createElement(emailSignIn.default, { ...props, startAt, allowed: true }))), /disabled/, startAt + ' opens once it passes')
  }
  assert.doesNotMatch(submit(renderToString(createElement(emailSignIn.default, { ...props, startAt: 'forgot', allowed: false }))), /disabled/, 'Send reset link needs no box')
  // The page keeps Google behind the same gate and hides the tick hint on the forgot step only.
  const page = await readFile('src/pages/FirebaseAccount.tsx', 'utf8')
  assert.match(page, /const googleButton = <button[^>]*disabled=\{busy \|\| !canSignIn\}/)
  assert.match(page, /allowed=\{canSignIn\}/)
  assert.equal(page.match(/emailStep === 'forgot'/g)?.length, 1, 'the tick hint is the only thing the page hides on the forgot step')
})

test('the order lookup and the unknown-order page use plain shop wording, with no "demo"', () => postgresCheckout(({ CustomerCommerce }) => {
  const page = (route, name) => renderToString(createElement(MemoryRouter, { initialEntries: [route] }, createElement(CustomerCommerce, { page: name, cart: [], cartTotal: 0 })))
  const track = page('/track-order', 'track-order')
  assert.match(track, />Find an order</)
  assert.doesNotMatch(track, /demo/i)
  assert.match(track, /Find order/, 'the button and the link target stay')
  const unknown = page('/order-status?ref=KS-0000000000000000', 'order-status')
  assert.match(unknown, />Order unavailable</)
  assert.match(unknown, /Check the reference and try again, or contact the shop\./)
  assert.match(unknown, /href="\/track-order"[^>]*>Look up an order</, 'the link stays')
  assert.doesNotMatch(unknown, /demo/i)
}))

// The "N products" line must match the tiles on the page. The price-pending sweets feed only the search suggestions.
test('the product count equals the product tiles on the shop, a category page and a partial search', async () => {
  const { ProductPage } = await vite.ssrLoadModule('/src/pages/ProductPage.tsx')
  const prices = { '250g': 100, '500g': 190, '1kg': 370 }
  const item = (id, name, category) => ({ id, name, description: name + ' made fresh', category, image: '/brand/x.webp', prices })
  const products = [item(1, 'Kaju Katli', 'Traditional Sweets'), item(2, 'Boondi Laddu', 'Traditional Sweets'),
    item(3, 'Carrot Halwa', 'Traditional Sweets'), item(4, 'Badam Halwa', 'Dry Fruit Sweets'), item(5, 'Mysore Pak', 'Ghee Sweets')]
  const categories = [['Traditional Sweets', 'traditional-sweets'], ['Dry Fruit Sweets', 'dry-fruit-sweets'], ['Ghee Sweets', 'ghee-sweets']]
    .map(([name, slug]) => ({ name, slug, route: 'sweets', image: '/brand/x.webp' }))
  const render = (path, page, list) => renderToString(createElement(MemoryRouter, { initialEntries: [path] }, createElement(ProductPage, {
    page, products: list, categories, weights: {}, onWeightChange() {}, onAddToCart() {}, wishlist: [], onToggleWishlist() {},
    catalogSearch: '', onNavigate() {}, wishlistOnly: false, offerFeed: {}, collections: [], onViewProduct() {},
  })))
  const shown = html => Number(/role="status">(\d+)(?:<!-- -->)? (?:<!-- -->)?product/.exec(html)?.[1])
  const tiles = html => (html.match(/<article/g) ?? []).length
  const cases = [
    ['all products', render('/shop-all', 'shop-all', products), 5],
    ['a category page', render('/sweets/traditional-sweets', 'sweets', products.filter(p => p.category === 'Traditional Sweets')), 3],
    ['a search that matches part of the list', render('/shop-all?q=halwa', 'shop-all', products), 2],
  ]
  for (const [name, html, expected] of cases) {
    assert.equal(tiles(html), expected, name + ': tiles')
    assert.equal(shown(html), expected, name + ': the count follows the tiles')
  }
  const none = render('/shop-all?q=halwa', 'shop-all', products.filter(p => !/halwa/i.test(p.name)))
  assert.match(none, /No matching products/, 'a search that only the price-pending sweets match is an empty result')
  assert.equal(shown(none), 0)
})

test('a category page says what is in its sweets, and the festival page drops the Pongal date once it is over', async t => {
  const { ProductPage } = await vite.ssrLoadModule('/src/pages/ProductPage.tsx')
  const shop = (path, page, wishlistOnly = false) => renderToString(createElement(MemoryRouter, { initialEntries: [path] }, createElement(ProductPage, {
    page, products: [], categories: [{ name: 'Ghee Sweets', slug: 'ghee-sweets', route: 'sweets', image: '/brand/x.webp' }], weights: {}, onWeightChange() {}, onAddToCart() {},
    wishlist: [], onToggleWishlist() {}, catalogSearch: '', onNavigate() {}, wishlistOnly, offerFeed: {}, collections: [], onViewProduct() {},
  }))).replaceAll('<!-- -->', '')
  assert.match(shop('/sweets/ghee-sweets', 'sweets'), /<p class="shop-category-line module-content-wrap">Two of our sweets are made only with ghee, with no oil: Ghee Mysore Pak and <a href="\/products\/special-laddoo"[^>]*>Special Laddoo<\/a>\.<\/p>/)
  for (const html of [shop('/shop-all', 'shop-all'), shop('/sweets/ghee-sweets', 'sweets', true)]) assert.doesNotMatch(html, /shop-category-line/)
  globalThis.window = { location: { hostname: 'shop.test' } }
  const { InfoPage } = await vite.ssrLoadModule('/src/pages/InfoPage.tsx').finally(() => { delete globalThis.window })
  const asked = () => [...renderToString(createElement(MemoryRouter, null, createElement(InfoPage, { page: 'festival-preorders' }))).matchAll(/<h3[^>]*>([^<]+)<\/h3>/g)].map(match => match[1])
  const last = 'What is the last date to order for Pongal?', which = 'Which sweets can I order for Pongal?'
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-10T23:59:59+05:30') })
  assert.deepEqual(asked().filter(heading => /Pongal/.test(heading)), [last, which])
  t.mock.timers.setTime(Date.parse('2027-01-11T00:00:00+05:30'))
  assert.deepEqual(asked().filter(heading => /Pongal/.test(heading)), [which])
})

test('the search dropdown lists a sweet once: its "Enquire by phone" twin hides when a real product has the same name', async () => {
  const { ProductSearch, withoutPricedTwins } = await vite.ssrLoadModule('/src/components/ProductSearch.tsx')
  const laddoo = { id: 'p1', name: 'Special Laddoo', category: 'Traditional Sweets', description: '', slug: 'special-laddoo' }
  const enquiries = [{ name: 'special laddoo ', category: 'Traditional Sweets' }, { name: 'Dry Fruit Halwa', category: 'Dry Fruit Sweets' }]
  assert.deepEqual(withoutPricedTwins([laddoo], enquiries).map(sweet => sweet.name), ['Dry Fruit Halwa'], 'matched ignoring case and spaces')
  assert.deepEqual(withoutPricedTwins([], enquiries), enquiries, 'with no product of that name every enquiry stays')
  const html = renderToString(createElement(ProductSearch, { products: [laddoo], enquiries, initialQuery: '', label: 'Search sweets', onSearch() {}, onNavigate() {} }))
  assert.equal(html.split('Special Laddoo').length - 1, 1, 'Special Laddoo shows once')
  assert.equal(html.split('Enquire by phone').length - 1, 1, 'only Dry Fruit Halwa is still an enquiry')
  assert.match(html, /Dry Fruit Halwa/)
})

// ---- country picker in the phone field ----
const pickerCountries = [
  { name: 'United States', code: 'US', dial: '1' }, { name: 'India', code: 'IN', dial: '91' }, { name: 'Singapore', code: 'SG', dial: '65' },
  { name: 'Antarctica', code: 'AQ' }, { name: 'United Kingdom', code: 'GB', dial: '44' }, { name: 'Indonesia', code: 'ID', dial: '62' },
  { name: 'Australia', code: 'AU', dial: '61' },
]

test('a flag is two regional indicator letters made from the ISO code', async () => {
  const { flagEmoji } = await vite.ssrLoadModule('/src/data/countryPicker.ts')
  assert.equal(flagEmoji('IN'), '\u{1F1EE}\u{1F1F3}')
  assert.equal(flagEmoji('sg'), '\u{1F1F8}\u{1F1EC}', 'case does not matter')
  for (const bad of ['', 'I', 'IND', '1N', 'I N']) assert.equal(flagEmoji(bad), '', JSON.stringify(bad))
})

test('the picker pins India (and the form country), drops countries without a dial code, and sorts the rest A to Z', async () => {
  const { pickerGroups, INDIA } = await vite.ssrLoadModule('/src/data/countryPicker.ts')
  const plain = pickerGroups(pickerCountries, [INDIA])
  assert.deepEqual(plain.pinned.map(c => c.code), ['IN'])
  assert.deepEqual(plain.rest.map(c => c.name), ['Australia', 'Indonesia', 'Singapore', 'United Kingdom', 'United States'], 'no Antarctica, no second India')
  const sg = pickerGroups(pickerCountries, [INDIA, pickerCountries[2]])
  assert.deepEqual(sg.pinned.map(c => c.code), ['IN', 'SG'])
  assert.ok(!sg.rest.some(c => c.code === 'SG'), 'a pinned country is not listed twice')
  assert.deepEqual(pickerGroups([], [INDIA]).rest, [], 'before the list loads only the pinned India shows')
  assert.deepEqual(pickerGroups(pickerCountries, [INDIA, { ...INDIA }]).pinned.map(c => c.code), ['IN'], 'a form country that is India does not pin it twice')
})

test('the picker search matches the name, the ISO code and the dial digits, with or without a +', async () => {
  const { searchCountries, pickerGroups, INDIA } = await vite.ssrLoadModule('/src/data/countryPicker.ts')
  const { pinned, rest } = pickerGroups(pickerCountries, [INDIA]); const all = [...pinned, ...rest]
  const names = query => searchCountries(all, query).map(c => c.name)
  assert.deepEqual(names(''), all.map(c => c.name))
  assert.deepEqual(names('  '), all.map(c => c.name))
  assert.deepEqual(names('sing'), ['Singapore'])
  assert.deepEqual(names('SG'), ['Singapore'], 'the ISO code')
  assert.deepEqual(names('91'), ['India'])
  assert.deepEqual(names('+91'), ['India'])
  assert.deepEqual(names('+6').sort(), ['Australia', 'Indonesia', 'Singapore'], 'a dial prefix lists every code that starts with it')
  assert.deepEqual(names('zzz'), [])
})

test('the picker label names the country and its code, and the arrow keys move within the list', async () => {
  const { pickerLabel, moveActive, INDIA } = await vite.ssrLoadModule('/src/data/countryPicker.ts')
  assert.equal(pickerLabel(INDIA), 'Country code, India +91')
  assert.equal(pickerLabel(undefined), 'Country code, not chosen')
  assert.equal(moveActive('ArrowDown', 0, 5), 1)
  assert.equal(moveActive('ArrowDown', 4, 5), 4, 'stops at the last row')
  assert.equal(moveActive('ArrowUp', 0, 5), 0, 'stops at the first row')
  assert.equal(moveActive('ArrowUp', 3, 5), 2)
  assert.equal(moveActive('Home', 3, 5), 0)
  assert.equal(moveActive('End', 1, 5), 4)
  assert.equal(moveActive('a', 1, 5), null, 'another key is not ours')
  assert.equal(moveActive('ArrowDown', 0, 0), 0, 'an empty list stays at 0')
})

// The phone field reads the country list from a module-level cache, so these tests use their own server and a seeded list.
async function phoneModules(run) {
  const server = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { resolve: { externalConditions: ['node', 'module-sync'] } }, server: { middlewareMode: true, hmr: false, watch: null }, appType: 'custom',
  })
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ data: pickerCountries }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const { loadCountries } = await server.ssrLoadModule('/src/data/countries.ts')
    await loadCountries()
    return await run(await server.ssrLoadModule('/src/components/PhoneField.tsx'))
  } finally { globalThis.fetch = realFetch; await server.close() }
}

test('the phone field starts with a country-code button: India by default, the form country when it has a code', () => phoneModules(({ PhoneField }) => {
  const field = props => renderToString(createElement(PhoneField, props))
  const india = field({})
  assert.match(india, /<button[^>]*type="button"[^>]*aria-label="Country code, India \+91"[^>]*>/)
  assert.match(india, /aria-haspopup="listbox"/)
  assert.match(india, /aria-expanded="false"/)
  assert.doesNotMatch(india, /role="listbox"|role="combobox"/, 'the card is closed until it is opened')
  assert.match(india.match(/<input name="phone"[^>]*>/)[0], /data-dial="91"/)
  assert.equal(field({ country: ' india ' }).match(/data-dial="91"/g).length, 1)
  const sg = field({ country: 'Singapore' })
  assert.match(sg, /aria-label="Country code, Singapore \+65"/)
  assert.match(sg.match(/<input name="phone"[^>]*>/)[0], /data-dial="65"/)
  assert.match(sg, /Digits after the fixed \+65/, 'the hint still names the code')
  assert.match(india, /10 digits, after the fixed \+91/)
  const unknown = field({ country: 'International' })
  assert.match(unknown, /aria-label="Country code, not chosen"/)
  assert.doesNotMatch(unknown.match(/<input name="phone"[^>]*>/)[0], /data-dial/, 'no code, so the full international field')
}))

test('a form that only takes Indian numbers can keep the fixed +91 with no picker', () => phoneModules(({ PhoneField }) => {
  const html = renderToString(createElement(PhoneField, { name: 'contact', pickCountry: false }))
  assert.match(html, /<span class="ks-field-prefix"[^>]*>\+91<\/span>/)
  assert.doesNotMatch(html, /<button/)
  assert.match(html.match(/<input name="contact"[^>]*>/)[0], /data-dial="91"/)
}))

test('the form country gives the starting code: India, a listed country, none for "International", and +91 for a blank or Indian box when the list could not load', async () => {
  const { resolveOwnCountry, INDIA } = await vite.ssrLoadModule('/src/data/countryPicker.ts')
  const sg = pickerCountries[2]
  for (const country of [undefined, '', 'India', ' india ']) assert.equal(resolveOwnCountry(country, []), INDIA, JSON.stringify(country))
  assert.equal(resolveOwnCountry('Singapore', pickerCountries), sg)
  assert.equal(resolveOwnCountry('Singapore', []), undefined, 'while the list is on its way the international field shows')
  assert.equal(resolveOwnCountry('Atlantis', pickerCountries), undefined, 'a country with no code gets the full international field')
  assert.equal(resolveOwnCountry('Singapore', []), undefined, 'the list failed: a foreign country gets the full international field, never +91 beside Singapore')
  assert.equal(resolveOwnCountry('', []), INDIA, 'a blank box still falls back to +91 when the list failed')
  assert.equal(resolveOwnCountry('India', []), INDIA)
  assert.equal(resolveOwnCountry('International', pickerCountries), undefined, 'an older foreign number stays international')
  assert.equal(resolveOwnCountry('International', []), undefined, 'and is never turned into +91')
})

test('a country list that fails to load gives an empty list and is asked for again next time', async () => {
  const server = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { resolve: { externalConditions: ['node', 'module-sync'] } }, server: { middlewareMode: true, hmr: false, watch: null }, appType: 'custom',
  })
  const realFetch = globalThis.fetch
  let calls = 0
  const answers = [() => { throw new TypeError('network') }, () => new Response('nope', { status: 503 }), () => new Response(JSON.stringify({ data: 'not a list' })),
    () => new Response(JSON.stringify({ data: pickerCountries }))]
  globalThis.fetch = async () => answers[calls++]()
  try {
    const { loadCountries } = await server.ssrLoadModule('/src/data/countries.ts')
    assert.deepEqual(await loadCountries(), [], 'network error')
    assert.deepEqual(await loadCountries(), [], 'server error')
    assert.deepEqual(await loadCountries(), [], 'not a list')
    assert.equal((await loadCountries()).length, pickerCountries.length, 'the fourth try works')
    assert.equal(calls, 4, 'every failure was retried, the success is kept')
  } finally { globalThis.fetch = realFetch; await server.close() }
})

test('a typed or pasted code never switches the chosen country: it is stripped only when it is the chosen code', async () => {
  const { cleanIndianMobile, cleanNationalNumber } = await vite.ssrLoadModule('/src/components/PhoneField.tsx')
  assert.equal(cleanIndianMobile('+91 98765 43210'), '9876543210', 'the chosen code, stripped')
  assert.equal(cleanIndianMobile('+44 7700 900123'), '+447700900123', 'the Indian cleaner leaves another code; cleanPhoneInput then keeps the digits and the pattern flags them')
  assert.equal(cleanNationalNumber('+44 7700 900123', '44', 'GB'), '7700900123')
  assert.equal(cleanNationalNumber('+65 9123 4567', '44', 'GB'), '+6591234567', 'Singapore digits pasted under the UK code stay put and fail the pattern')
  assert.doesNotMatch('+6591234567', /^[0-9]{6,13}$/)
  assert.equal(cleanNationalNumber('0091 98765 43210', '44', 'GB'), '0919876543210', 'another country\'s 00 prefix is not recognised either')
})

test('Tab in the picker search box moves on to the number, Shift+Tab back to the country button (WCAG 2.4.3)', async () => {
  const { tabLanding } = await vite.ssrLoadModule('/src/data/countryPicker.ts')
  assert.equal(tabLanding(false), 'number')
  assert.equal(tabLanding(true), 'button')
})

test('number boxes keep only digits (and one decimal point where money is typed)', async () => {
  const { digitsOnly, decimalOnly } = await vite.ssrLoadModule('/src/data/numberInput.ts')
  assert.equal(digitsOnly('12abc3'), '123')
  assert.equal(digitsOnly('abc'), '')
  assert.equal(digitsOnly('1e5+-.'), '15', 'what type=number lets through is dropped')
  assert.equal(digitsOnly('\u0661\u0662\u0663 \uff11\uff12'), '', 'non-ASCII digits are dropped')
  assert.equal(digitsOnly('600 001 99', 6), '600001', 'cut to the length')
  assert.equal(decimalOnly('12a.5.0'), '12.50')
  assert.equal(decimalOnly('1.999'), '1.99', 'two decimals at most')
  assert.equal(decimalOnly('.5'), '.5')
  assert.equal(decimalOnly('-3,000'), '3000')
  assert.equal(decimalOnly('abc'), '')
})

test('the phone box keeps digits only, and the pasted +code is stripped only when it is the chosen one', async () => {
  const { cleanPhoneInput } = await vite.ssrLoadModule('/src/components/PhoneField.tsx')
  for (const [typed, want] of [['+91 98765 43210', '9876543210'], ['(+91) 98765-43210', '9876543210'], ['919876543210', '9876543210'], ['09876543210', '9876543210'],
    ['98765abc43210', '9876543210'], ['abc', ''], ['98765 4321O', '987654321'], ['\u0669\u0668', '']])
    assert.equal(cleanPhoneInput(typed, '91', 'IN'), want, typed)
  assert.equal(cleanPhoneInput('+44 7700 900123', '44', 'GB'), '7700900123')
  assert.equal(cleanPhoneInput('07700 900123', '44', 'GB'), '7700900123')
  assert.equal(cleanPhoneInput('+44 7700 900123', '91', 'IN'), '447700900123', 'another code is never turned into a country: the digits stay and the pattern flags them')
  assert.equal(cleanPhoneInput('+65 9123 4567', '44', 'GB'), '6591234567')
  assert.equal(cleanPhoneInput('+65 9123 4567'), '+6591234567', 'no code chosen: one leading + and digits')
  assert.equal(cleanPhoneInput('65+9123x4567'), '6591234567', 'a + in the middle goes')
  assert.equal(cleanPhoneInput('abc'), '')
  assert.equal(cleanPhoneInput('+'), '+')
})

test('the PIN box keeps 6 digits for India and leaves other countries\' postcodes alone', async () => {
  const { cleanPincode } = await vite.ssrLoadModule('/src/data/numberInput.ts')
  assert.equal(cleanPincode('6000a01-9', true), '600001', 'letters and symbols go, six digits at most')
  assert.equal(cleanPincode('SW1A 1AA', false), 'SW1A 1AA', 'a UK postcode keeps its letters')
  assert.equal(cleanPincode('K1A 0B1', false), 'K1A 0B1', 'so does a Canadian one')
})

test('the bulk enquiry quantity is a digits-only text box, not a number box that lets e, + and - in', async () => {
  globalThis.window = { location: { hostname: 'shop.test' } }
  const { InfoPage } = await vite.ssrLoadModule('/src/pages/InfoPage.tsx').finally(() => { delete globalThis.window })
  const html = renderToString(createElement(MemoryRouter, null, createElement(InfoPage, { page: 'bulk-enquiry' })))
  const quantity = html.match(/<input[^>]*name="quantity"[^>]*>/)?.[0] ?? ''
  assert.ok(quantity, 'the quantity box is on the bulk form')
  assert.doesNotMatch(quantity, /type="number"/)
  assert.match(quantity, /inputMode="numeric"/)
  assert.match(quantity, /pattern="\[1-9\]\[0-9\]\*"/)
  assert.match(quantity, /required/)
  // The heading is the one Google shows; the enquiry keeps its short subject, which the server sorts by.
  assert.match(html, /<h2[^>]*>Wedding and Bulk Sweets in Tamil Nadu<\/h2>/)
  assert.match(html, /About: <b>Bulk enquiries<\/b>/)
})

test('every sweet lists its ingredients, and names each allergen that is in them', async () => {
  const [{ ingredientLines }, { catalogProducts }, { catalogSlug }, { ProductDetailPage }] = await Promise.all(['/shared/sweetIngredients.ts', '/shared/catalog.ts', '/shared/catalogSlug.ts', '/src/pages/ProductDetailPage.tsx'].map(file => vite.ssrLoadModule(file)))
  for (const { name } of catalogProducts) {
    const [ingredients, contains] = ingredientLines(catalogSlug(name))
    assert.match(ingredients, /^Ingredients: [a-z].*\.$/, name)
    const named = contains.match(/^Contains: (.+)\.$/)[1].split(', ').sort()
    const expected = [['milk', /milk|ghee|khoya/], ['nuts', /cashew|almond|pista/], ['wheat', /wheat/]].filter(([, words]) => words.test(ingredients)).map(([allergen]) => allergen)
    assert.deepEqual(named, expected, name)
  }
  // A sweet added in the admin has no list yet: it says so and never shows another sweet's list.
  assert.deepEqual(ingredientLines('a-new-sweet'), ['Verified label information is pending for this product. Please confirm dietary requirements with the shop before ordering.'])
  const html = renderToString(createElement(MemoryRouter, null, createElement(ProductDetailPage, { product: { id: 1, name: 'Special Laddoo', description: 'Fixture.',
    category: 'Traditional Sweets', image: '/products/fixture.webp', prices: { '250g': 220, '500g': 430, '1kg': 840 } }, weight: '250g', onWeightChange() {}, onAdd() {} })))
  assert.match(html, /Ingredients and allergens<\/span>[\s\S]*<p>Ingredients: gram flour, sugar, ghee, a little cashew\.<\/p><p><strong>Contains: nuts, milk\.<\/strong><\/p><p>All our sweets are made in the same kitchen/)
})

test('a sweet names its other spelling or its ghee and oil under the description', async () => {
  const { ProductDetailPage } = await vite.ssrLoadModule('/src/pages/ProductDetailPage.tsx')
  const page = name => renderToString(createElement(MemoryRouter, null, createElement(ProductDetailPage, { product: { id: 1, name, description: 'Fixture.',
    category: 'Traditional Sweets', image: '/products/fixture.webp', prices: { '250g': 140, '500g': 270, '1kg': 520 } }, weight: '250g', onWeightChange() {}, onAdd() {} }))).replaceAll('<!-- -->', '')
  assert.match(page('Sonpapdi'), /Fixture\.<\/p><p class="product-description">Also called Soan Papdi\.<\/p>/)
  assert.match(page('Mysore Pak'), /Made with oil and a little ghee\. Want it made only with ghee\? See our <a href="\/products\/ghee-mysore-pak"[^>]*>Ghee Mysore Pak<\/a>\.<\/p>/)
  assert.match(page('Ghee Mysore Pak'), /Made only with ghee\. We do not add oil or vanaspati\.<\/p>/)
  assert.match(page('Ghee Mysore Pak'), /<strong>How many pieces are in 1 kg of Ghee Mysore Pak\?<\/strong><br\/>18 to 20 pieces\.<\/p>/)
  assert.match(page('Laddu'), /See our <a href="\/products\/special-laddoo"[^>]*>Special Laddoo<\/a>, which also has a little cashew\.<\/p>/)
  // The live list of a category takes the ghee-only sweets too.
  assert.match(readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), /=== category\.slug \|\| alsoListedIn\(category\.slug, productSlug\(item\)\)/)
  assert.doesNotMatch(page('Kalakand'), /Also (called|spelled)|Made (only )?with/)
})

test('admin money and count boxes are text boxes with a decimal or numeric keypad, not number boxes', async () => {
  const { decimalOnly } = await vite.ssrLoadModule('/src/data/numberInput.ts')
  assert.equal(decimalOnly('12a.5.0'), '12.50', 'the delivery charge example')
  assert.equal(decimalOnly('\u20b9 1,250.505'), '1250.50')
  for (const file of ['AdminDeliveryZones', 'AdminInventory', 'AdminCoupons', 'AdminPage']) {
    const source = readFileSync(new URL('../src/pages/' + file + '.tsx', import.meta.url), 'utf8')
    assert.doesNotMatch(source, /type="number"/, file + ' has no number box')
  }
})

// ---- M-2: the browser cuts a paste to maxLength BEFORE onChange can clean it ----
test('a pasted number with words and commas is cleaned first and cut to the real limit after', async () => {
  const { digitsOnly, decimalOnly } = await vite.ssrLoadModule('/src/data/numberInput.ts')
  const quantity = text => digitsOnly(text, 6)
  assert.equal(quantity('Qty 250 pcs'), '250')
  assert.equal(quantity('approx 250'), '250')
  assert.equal(quantity('1,00,000 pcs'), '100000')
  assert.equal(quantity('12345678'), '123456', 'longer than the limit: cut after cleaning')
  assert.equal(digitsOnly('about 25 or so', 2), '25')
  assert.equal(digitsOnly('Rs 12345', 6), '12345')
  const price = text => decimalOnly(text, 2, 9)
  assert.equal(price('Rs. 1,250.50'), '1250.50', 'a dot before the first digit is ignored')
  assert.equal(price('₹ .5'), '5')
  assert.equal(price('.5'), '.5', 'a dot the shopper typed first stays')
  assert.equal(price('1234567890.123'), '123456789', 'cut to nine characters after cleaning')
  assert.equal(price('12a.5.0'), '12.50')
  assert.equal(decimalOnly('1.999'), '1.99', 'the old two-argument form is unchanged')
})

test('boxes that clean a paste leave room for the raw text instead of letting the browser cut it first', () => {
  const room = (file, pattern) => {
    const source = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8')
    const inputs = source.match(pattern) ?? []
    assert.ok(inputs.length, file + ' ' + pattern)
    for (const input of inputs) {
      const limit = /maxLength=\{(\d+)\}/.exec(input)?.[1]
      assert.ok(limit === undefined || Number(limit) >= 20, file + ': ' + input.slice(0, 80) + ' cuts a paste at ' + limit)
    }
  }
  room('pages/InfoPage.tsx', /<input[^>]*name="quantity"[^>]*>/g)
  room('pages/AdminInventory.tsx', /<input[^>]*name="stock"[^>]*>/g)
  room('pages/AdminCoupons.tsx', /<input[^>]*name=\{?[`"][^>]*percent[^>]*>/g)
  room('pages/AdminPage.tsx', /<input[^>]*name="(?:basePrice|discountPercent)"[^>]*>/g)
  room('pages/AdminPage.tsx', /<input name=\{w\}[^>]*>/g)
  const location = readFileSync(new URL('../src/components/LocationFields.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(location, /checkout \? 6 : 16/, 'the PIN box does not cut a pasted "PIN 600 001" to six raw characters')
})

test('the India PIN box brings up the number keyboard on any form, not only at checkout', async () => {
  const { LocationFields } = await vite.ssrLoadModule('/src/components/LocationFields.tsx')
  const pin = checkout => renderToString(createElement(LocationFields, { checkout, value: { country: 'India', state: 'Tamil Nadu', city: 'Chennai', pincode: '' }, change() {} })).match(/<input[^>]*name="pincode"[^>]*>/)?.[0] ?? ''
  assert.match(pin(true), /inputMode="numeric"/)
  assert.match(pin(false), /inputMode="numeric"/)
  const abroad = renderToString(createElement(LocationFields, { value: { country: 'United Kingdom', state: '', city: '', pincode: '' }, change() {} })).match(/<input[^>]*name="pincode"[^>]*>/)?.[0] ?? ''
  assert.doesNotMatch(abroad, /inputMode="numeric"/, 'a UK postcode has letters')
})

// ---- L-9: a paste with words before the number is cleaned before it is cut ----
test('a number pasted after words is cleaned first: "Call me on +91 98765 43210" gives 9876543210', async () => {
  const { cleanPhoneInput } = await vite.ssrLoadModule('/src/components/PhoneField.tsx')
  assert.equal(cleanPhoneInput('Call me on +91 98765 43210', '91', 'IN'), '9876543210')
  assert.equal(cleanPhoneInput('Mobile: +91 98765 43210', '91', 'IN'), '9876543210')
  assert.equal(cleanPhoneInput('Phone number is 098765 43210 thanks', '91', 'IN'), '9876543210')
  assert.equal(cleanPhoneInput('Call me on +44 7700 900123', '44', 'GB'), '7700900123')
  assert.equal(cleanPhoneInput('Mobile: +65 9123 4567', undefined, undefined), '+6591234567', 'no country: the full number keeps its +')
  // Too many digits is cut at the 15-digit ceiling and nothing more, so an over-long number still fails the pattern
  // instead of being trimmed into a different, valid-looking one.
  assert.equal(cleanPhoneInput('+91 98765 43210 12345 6789', '91', 'IN').length, 15)
  assert.doesNotMatch(cleanPhoneInput('+91 98765 43210 12345', '91', 'IN'), /^[6-9][0-9]{9}$/)
})

test('the phone box leaves room for a long pasted line before the cleaner runs', () => phoneModules(({ PhoneField }) => {
  const box = renderToString(createElement(PhoneField, { country: 'India' })).match(/<input[^>]*name="phone"[^>]*>/)?.[0] ?? ''
  const limit = /maxLength="(\d+)"/.exec(box)?.[1]
  assert.ok(limit && Number(limit) >= 40, 'maxLength ' + limit)
}))

// ---- One country for the phone button and the Country box (owner, 20 Dec) ----
const syncList = [
  { name: 'India', code: 'IN', dial: '91' }, { name: 'Bahrain', code: 'BH', dial: '973' },
  { name: 'United Kingdom', code: 'GB', dial: '44' }, { name: 'Bouvet Island', code: 'BV' },
]

test('the phone button follows the Country box every time it names a country, and free text leaves it alone', async () => {
  const { followBox, resolveOwnCountry, INDIA } = await vite.ssrLoadModule('/src/data/countryPicker.ts')
  const own = box => resolveOwnCountry(box, syncList)
  let state = { picked: null, followed: undefined }
  const typeBox = box => { state = followBox(state.picked, box, own(box), state.followed); return state.picked?.code }
  assert.equal(typeBox('India'), 'IN', 'both start at India')
  assert.equal(typeBox('bahrain'), 'BH', 'any spelling of a list country moves the button')
  assert.equal(typeBox('Bahrai'), 'BH', 'free text that matches no country leaves the button as it is')
  assert.equal(typeBox('india'), 'IN', 'and again, after the button was already moved once')
  assert.equal(typeBox('Bahrain'), 'BH')
  assert.equal(typeBox('Bouvet Island'), 'BH', 'a country with no dialling code cannot be the button')
  assert.equal(typeBox('United Kingdom'), 'GB')
  assert.equal(typeBox(''), 'GB', 'a cleared box says nothing, so the button does not jump to India')
  assert.equal(followBox(INDIA, '  ', INDIA, undefined).picked, INDIA)
})

test('picking a country on the button sets the Country box to its list name; the same country keeps state, city and PIN', async () => {
  const { placeAfterPick, listSpelling } = await vite.ssrLoadModule('/src/components/LocationFields.tsx')
  const place = { country: 'India', state: 'Tamil Nadu', city: 'Chennai', pincode: '600001' }
  assert.deepEqual(placeAfterPick(place, syncList[1]), { country: 'Bahrain', state: '', city: '', pincode: '' }, 'a Country change clears the rest')
  assert.deepEqual(placeAfterPick({ ...place, country: 'india' }, syncList[0]), { ...place, country: 'India' }, 'the same country only fixes the spelling')
  assert.deepEqual(placeAfterPick({ country: '', state: '', city: '', pincode: '' }, syncList[0]), { country: 'India', state: '', city: '', pincode: '' })
  assert.deepEqual(placeAfterPick({ ...place, country: 'Ind' }, syncList[0]), { country: 'India', state: '', city: '', pincode: '' }, 'free text is replaced by the pick')
  // The box shows the list's own spelling once it names a country; anything else is left as typed.
  assert.deepEqual(listSpelling({ ...place, country: 'india' }, syncList), { ...place, country: 'India' })
  assert.deepEqual(listSpelling({ ...place, country: ' united kingdom ' }, syncList).country, 'United Kingdom')
  assert.equal(listSpelling(place, syncList), place, 'already spelled the list way: the same object')
  const free = { ...place, country: 'Narnia' }
  assert.equal(listSpelling(free, syncList), free)
})

test('every country name in the list fits the server\'s 80 characters, so a picked name is accepted as it is', async () => {
  const { createRequire } = await import('node:module')
  const { getCountries } = createRequire(import.meta.url)('@countrystatecity/countries')
  const names = (await getCountries()).map(item => item.name)
  assert.ok(names.length > 200)
  assert.ok(names.every(name => name.trim() === name && name.length >= 1 && name.length <= 80), 'a name is too long')
})

test('both InfoPage forms hand a picked country to the Country box', () => {
  const page = readFileSync(new URL('../src/pages/InfoPage.tsx', import.meta.url), 'utf8')
  assert.equal(page.match(/<PhoneField country=\{place\.country\} onCountry=\{country => setPlace\(placeAfterPick\(place, country\)\)\}/g)?.length, 2)
})

// ---- Lows from the phone-sync review (L-11, L-12, L-13) ----
test('a number pasted with another country\'s code is fixed when the country changes, as long as the visitor has not edited it', () => phoneModules(({ recleanForCountry }) => {
  const gb = { dial: '44', code: 'GB' }, sg = { dial: '65', code: 'SG' }
  // "+65 9123 4567" under GB is stored as 6591234567; the typed text remembers the +65.
  assert.equal(recleanForCountry('6591234567', '+65 9123 4567', gb, sg), '91234567')
  assert.equal(recleanForCountry('6591234567', '', gb, sg), '6591234567', 'with no typed text to go back to the digits stay as they are')
  assert.equal(recleanForCountry('6591234568', '+65 9123 4567', gb, sg), '6591234568', 'an edited number is not rebuilt from older text')
  assert.equal(recleanForCountry('7700900123', '07700 900123', gb, sg), '7700900123')
}))

test('the Country box applies the list spelling on blur and when Enter submits straight from it', () => {
  const source = readFileSync(new URL('../src/components/LocationFields.tsx', import.meta.url), 'utf8')
  assert.match(source, /onBlur=\{key === 'country' && !checkout \? \(\) => setFields\(listSpelling\(fields, countries\)\)/)
  assert.match(source, /onKeyDown=\{key === 'country' && !checkout \? event => \{ if \(event\.key === 'Enter'\) fixSpelling\(event\.currentTarget\) \}/)
  assert.match(source, /function fixSpelling\(input: HTMLInputElement\) \{[^}]*input\.value = next\.country/)
})

// ---- The website names only the shop Gmail (owner, 20 Dec) ----
test('the contact email is the shop address unless a build sets VITE_STORE_CONTACT_EMAIL', async () => {
  const contact = await vite.ssrLoadModule('/src/data/storeContact.ts')
  const { storeEmail } = await vite.ssrLoadModule('/shared/storeLocation.ts')
  assert.equal(contact.storeContactEmail, storeEmail)
  assert.equal(contact.storeEmailLink('Hello').startsWith('mailto:' + storeEmail + '?'), true)
})

// ---- Stock: Only X kg left per sweet, no inventory panel (owner, 21 Dec) ----
const apiProduct = variants => ({ id: 7, slug: 'mysore-pak', name: 'Mysore Pak', category: 'sweets', image: '/products/x.webp', description: 'Ghee.', variants })

test('a weight the shop ticked out of stock is sold out; the others and an untouched product are not', async () => {
  const { catalogProduct, isSoldOut } = await vite.ssrLoadModule('/src/data/catalogClient.ts')
  const product = catalogProduct(apiProduct([
    { id: 11, sku: 'MP-250', weight: '250g', pricePaise: 20000, outOfStock: false },
    { id: 12, sku: 'MP-500', weight: '500g', pricePaise: 38000, outOfStock: true },
    { id: 13, sku: 'MP-1K', weight: '1kg', pricePaise: 70000, outOfStock: false },
  ]))
  assert.deepEqual(product.soldOut, ['500g'])
  assert.equal(isSoldOut(product, '500g'), true)
  assert.equal(isSoldOut(product, '250g'), false)
  const plain = catalogProduct(apiProduct([{ weight: '250g', pricePaise: 20000 }, { weight: '500g', pricePaise: 38000 }, { weight: '1kg', pricePaise: 70000 }]))
  assert.equal(plain.soldOut, undefined)
  assert.equal(isSoldOut(plain, '1kg'), false)
  assert.equal(isSoldOut({ ...plain, inStock: false }, '250g'), true, 'a product marked out of stock stays out for every weight')
})

test('"1 kg left": under 1000 g in grams, otherwise kg with at most one decimal, and nothing when stock is not limited', async () => {
  const { stockLeftLabel, manualGrams } = await vite.ssrLoadModule('/src/data/stockLeft.ts')
  assert.equal(stockLeftLabel(1000), '1 kg left')
  assert.equal(stockLeftLabel(5000), '5 kg left')
  assert.equal(stockLeftLabel(3500), '3.5 kg left')
  assert.equal(stockLeftLabel(750), '750 g left')
  assert.equal(stockLeftLabel(999), '999 g left')
  for (const none of [0, -5, null, undefined, 'x']) assert.equal(stockLeftLabel(none), null, String(none))
  assert.equal(manualGrams('3.5', 'kg'), 3500)
  assert.equal(manualGrams(' 750 ', 'g'), 750)
  assert.equal(manualGrams('0', 'kg'), null)
  assert.equal(manualGrams('', 'g'), null)
  assert.equal(manualGrams('abc', 'kg'), null)
  assert.equal(manualGrams('0.0004', 'kg'), null, 'less than a gram')
})

test('a weight bigger than what is left is sold out; the rest still sell; 0 is out of stock; a ticked weight stays out', async () => {
  const { isSoldOut, soldOutLabel } = await vite.ssrLoadModule('/src/data/catalogClient.ts')
  const stock = grams => ({ stockLeftGrams: grams })
  assert.deepEqual(['250g', '500g', '1kg'].map(w => isSoldOut(stock(1000), w)), [false, false, false], '1 kg left still sells a 1 kg pack')
  assert.deepEqual(['250g', '500g', '1kg'].map(w => isSoldOut(stock(750), w)), [false, false, true])
  assert.deepEqual(['250g', '500g', '1kg'].map(w => isSoldOut(stock(300), w)), [false, true, true])
  assert.deepEqual(['250g', '500g', '1kg'].map(w => isSoldOut(stock(0), w)), [true, true, true])
  assert.deepEqual(['250g', '500g', '1kg'].map(w => isSoldOut(stock(null), w)), [false, false, false], 'null is always available')
  assert.equal(isSoldOut({ stockLeftGrams: 5000, soldOut: ['500g'] }, '500g'), true, 'a weight the shop ticked out stays out')
  assert.equal(soldOutLabel(stock(750), '1kg'), 'Sold out')
  assert.equal(soldOutLabel(stock(0), '250g'), 'Out of stock')
  assert.equal(soldOutLabel({ soldOut: ['500g'] }, '500g'), 'Out of stock')
  assert.equal(soldOutLabel({ inStock: false }, '250g'), 'Out of stock')
})

test('the public catalog keeps stockLeftGrams, and the storefront shows "750 g left" under the card and the detail page', () => phoneModules(async () => {
  const { catalogProduct } = await vite.ssrLoadModule('/src/data/catalogClient.ts')
  const { StockLeft } = await vite.ssrLoadModule('/src/components/StockLeft.tsx')
  const variants = [{ weight: '250g', pricePaise: 20000 }, { weight: '500g', pricePaise: 38000 }, { weight: '1kg', pricePaise: 70000 }]
  assert.equal(catalogProduct({ ...apiProduct(variants), stockLeftGrams: 750 }).stockLeftGrams, 750)
  assert.match(renderToString(createElement(StockLeft, { product: { stockLeftGrams: 750 } })), />750 g left</)
  assert.equal(renderToString(createElement(StockLeft, { product: { stockLeftGrams: null } })), '')
  assert.equal(renderToString(createElement(StockLeft, { product: { stockLeftGrams: 0 } })), '', '0 is shown as Out of stock on the button instead')
}))

test('the admin Stock control: five labelled choices, the live value, a manual amount and unit, and the save is one strict PATCH', () => phoneModules(async () => {
  const { ProductStock, saveStockLeft } = await vite.ssrLoadModule('/src/components/ProductStock.tsx')
  const html = product => renderToString(createElement(ProductStock, { product, csrfToken: 'token' }))
  const first = html({ id: 7, stockLeftGrams: null })
  assert.match(first, /<legend>Stock<\/legend>/)
  const chips = first.match(/<input[^>]*type="radio"[^>]*>/g)
  assert.equal(chips.length, 5)
  const labels = first.match(/<label[^>]*class="ks-admin-chip"[^>]*>.*?<\/label>/g).map(label => label.replace(/<[^>]+>/g, ''))
  assert.deepEqual(labels, ['Always available', '1 kg left', '5 kg left', 'Manual', 'Out of stock'])
  assert.equal(chips.filter(chip => /checked/.test(chip)).length, 1)
  assert.match(chips[0], /checked/)
  assert.match(first, /Now: always available/)
  assert.doesNotMatch(first, /name="stock-amount"/, 'the amount box shows only for Manual')
  assert.match(html({ id: 7, stockLeftGrams: 1000 }).match(/<input[^>]*value="one"[^>]*>/)[0], /checked/)
  assert.match(html({ id: 7, stockLeftGrams: 0 }).match(/<input[^>]*value="out"[^>]*>/)[0], /checked/)
  assert.match(html({ id: 7, stockLeftGrams: 0 }), /Now: out of stock/)
  const manual = html({ id: 7, stockLeftGrams: 3500 })
  assert.match(manual.match(/<input[^>]*value="manual"[^>]*>/)[0], /checked/)
  assert.match(manual, /Now: 3\.5 kg left/)
  const amount = manual.match(/<input[^>]*name="stock-amount"[^>]*>/)[0]
  assert.match(amount, /value="3\.5"/)
  assert.match(amount, /inputMode="decimal"/)
  assert.match(manual, /<select[^>]*name="stock-unit"[^>]*aria-label="Unit"/)
  assert.match(manual, /<option value="kg" selected="">kg<\/option>/)
  assert.match(manual, /<button[^>]*type="button"[^>]*>Save amount<\/button>/)
  const realFetch = globalThis.fetch
  const seen = []
  let reply = { status: 200, body: { data: { stockLeftGrams: 1000 } } }
  globalThis.fetch = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } }) }
  try {
    assert.equal(await saveStockLeft(7, 1000, 'csrf-1'), 1000)
    assert.equal(seen[0].url, '/api/v1/admin/products/7/stock-left')
    assert.equal(seen[0].init.method, 'PATCH')
    assert.equal(seen[0].init.body, '{"grams":1000}')
    assert.equal(seen[0].init.headers['X-CSRF-Token'], 'csrf-1')
    assert.equal(seen[0].init.headers['X-SKS-Auth'], '1')
    reply = { status: 200, body: { data: { stockLeftGrams: null } } }
    assert.equal(await saveStockLeft(7, null, 'csrf-1'), null)
    assert.equal(seen[1].init.body, '{"grams":null}')
    reply = { status: 403, body: { error: { code: 'CSRF_DENIED', message: 'Request unavailable.' } } }
    await assert.rejects(saveStockLeft(7, 0, 'csrf-1'), { message: 'Request unavailable.' })
    reply = { status: 200, body: { data: { stockLeftGrams: 5000 } } }
    await assert.rejects(saveStockLeft(7, 1000, 'csrf-1'), /could not be saved/, 'an answer that does not match is not a success')
  } finally { globalThis.fetch = realFetch }
}))

test('every add-to-bag place asks isSoldOut for the chosen weight, and the Inventory panel is gone from the admin', () => {
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  for (const path of ['App.tsx', 'components/ShoppingOverlays.tsx', 'pages/HomePage.tsx', 'pages/ProductDetailPage.tsx', 'pages/ProductPage.tsx', 'components/MissingSweets.tsx']) {
    const source = read(path)
    assert.match(source, /isSoldOut\(/, path)
    assert.doesNotMatch(source, /inStock (===|!==) false/, path + ' still checks the whole product only')
  }
  assert.match(read('pages/CustomerCommerce.tsx'), /unavailableLines\(bag\.cart\)/, 'the checkout gate')
  const admin = read('pages/AdminPage.tsx')
  assert.doesNotMatch(admin, /name: 'Inventory'|AdminInventory/)
  assert.match(admin, /<AdminProductRow key=\{p\.id\} product=\{p\}/)
  assert.match(read('components/AdminProductRow.tsx'), /<ProductStock product=\{product\} csrfToken=\{csrfToken\}/)
  assert.doesNotMatch(admin, /WeightStock/)
  for (const path of ['components/ShoppingOverlays.tsx', 'pages/HomePage.tsx', 'pages/ProductDetailPage.tsx', 'pages/ProductPage.tsx']) assert.doesNotMatch(read(path), /\? 'Out of stock'|<span>Out of stock<\/span>/, path + ' uses soldOutLabel')
  for (const path of ['pages/HomePage.tsx', 'pages/ProductDetailPage.tsx', 'pages/ProductPage.tsx']) assert.match(read(path), /<StockLeft product=/, path)
})

test('checkout is one compact column: order summary, then Offers & Rewards with the coupon, then the steps, and the coupon box appears once', () => {
  const page = readFileSync(new URL('../src/pages/CustomerCommerce.tsx', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  const summary = page.indexOf('<details className="cc-panel cc-summary"')
  const offers = page.indexOf('<Panel title="Offers &amp; Rewards">{couponBox}</Panel>')
  const steps = page.indexOf('<div className="cc-stack">\n    {delivery ?')
  assert.ok(summary > 0 && offers > summary && steps > offers, 'summary, then offers, then the steps')
  assert.equal(page.match(/\{couponBox\}|couponBox=\{couponBox\}/g)?.length, 1, 'the coupon box is rendered in one place only')
  assert.match(page, /<summary><span>Order summary<\/span><span>\{count\} \{count === 1 \? 'item' : 'items'\}/)
  const css = readFileSync(new URL('../src/pages/CustomerCommerce.css', import.meta.url), 'utf8')
  assert.match(css, /\.cc-grid\.cc-compact \{[^}]*grid-template-columns: minmax\(0, 1fr\)/)
  assert.match(css, /\.cc-compact \.cc-panel \.button-primary[^{]*\{[^}]*width: 100%/)
})

// ---- The checkout address form in the order of the owner's picture (21 Dec) ----
test('the street the server takes is the house or building, then the area, joined and kept within 180 characters', async () => {
  const { composeStreet, streetTooLong } = await vite.ssrLoadModule('/src/components/CheckoutAddress.tsx')
  assert.equal(composeStreet(' 12 Main Road ', ' Krishnapuram '), '12 Main Road, Krishnapuram')
  assert.equal(composeStreet('12 Main Road', ''), '12 Main Road')
  assert.equal(composeStreet('', ''), '')
  assert.equal(streetTooLong('a'.repeat(90), 'b'.repeat(88)), false)
  assert.equal(streetTooLong('a'.repeat(90), 'b'.repeat(89)), true)
})

test('checkout asks for the address in order: PIN, house, area, city, state, phone, name, email, then Save as', () => postgresCheckout(({ CustomerCheckout }) => {
  const checkout = profile => renderToString(createElement(MemoryRouter, null, createElement(CustomerCheckout, {
    cart: [bagLine], cartTotal: 360, profile: { details: {}, csrfToken: 'token', ...profile },
  })))
  const html = checkout({})
  const at = name => html.indexOf(`name="${name}"`)
  const order = ['pincode', 'street', 'area', 'city', 'state', 'contact', 'name', 'email', 'address-label'].map(at)
  assert.ok(order.every(position => position > 0), 'every field is on the page: ' + order)
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'in the owner\'s order')
  const input = name => html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))[0]
  for (const name of ['pincode', 'street', 'city', 'state', 'name', 'email', 'contact']) assert.match(input(name), /required/, name + ' is required')
  assert.doesNotMatch(input('area'), /required/, 'the area is optional')
  assert.match(input('pincode'), /inputMode="numeric"/)
  assert.match(input('pincode'), /pattern="\[1-9\]\[0-9\]\{5\}"/)
  assert.match(input('pincode'), /maxLength="12"/, 'room for a pasted "600 001"; the change handler keeps six digits')
  assert.match(input('contact'), /inputMode="numeric"/)
  for (const name of ['pincode', 'street', 'city', 'state', 'name']) assert.match(input(name), /data-error="[^"]+"/, name + ' has its own message')
  assert.match(input('street'), /data-error="Enter your house number or building"/)
  assert.match(input('name'), /data-error="Enter your full name"/)
  assert.match(html, /<legend>Save as<\/legend>/)
  const chips = html.match(/<input[^>]*name="address-label"[^>]*>/g)
  assert.deepEqual(chips.map(chip => chip.match(/value="([^"]+)"/)[1]), ['Home', 'Friends', 'Work', 'Other'])
  assert.ok(chips.every(chip => /type="radio"/.test(chip) && !/checked/.test(chip)), 'radios, none chosen to start')
  assert.match(checkout({ details: { label: 'Work' } }).match(/<input[^>]*name="address-label"[^>]*value="Work"[^>]*>/)[0], /checked/, 'a saved label comes back chosen')
  assert.doesNotMatch(html, /Recipient name|Street address|Delivery country/, 'the old address fields are gone')
}))

test('a pasted PIN or phone keeps only its digits: "600 001" gives 600001, letters are dropped', async () => {
  const { cleanPincode } = await vite.ssrLoadModule('/src/data/numberInput.ts')
  const { cleanPhoneInput } = await vite.ssrLoadModule('/src/components/PhoneField.tsx')
  assert.equal(cleanPincode('600 001', true), '600001')
  assert.equal(cleanPincode('PIN: 6000-01abc', true), '600001')
  assert.equal(cleanPincode('6000019999', true), '600001', 'cleaned first, then cut to six')
  assert.equal(cleanPhoneInput('98765 43210', '91', 'IN'), '9876543210')
  assert.equal(cleanPhoneInput('+91 98765-4x3210', '91', 'IN'), '9876543210')
})

test('the session timer waits at most a day: a 30-day deadline does not overflow setTimeout and fire at once', async () => {
  const { sessionTimerDelay } = await vite.ssrLoadModule('/src/data/sessionTimer.ts')
  const now = 1_000_000
  assert.equal(sessionTimerDelay(now - 5000, now), 500, 'a deadline already past waits the 0.5 s floor')
  assert.equal(sessionTimerDelay(now + 60_000, now), 60_100, 'a near deadline waits until it, plus 100 ms')
  assert.equal(sessionTimerDelay(now + 30 * 86_400_000, now), 86_400_000, '30 days is cut to one day, under the 2^31-1 ms limit')
  assert.ok(sessionTimerDelay(now + 1e15, now) <= 2 ** 31 - 1)
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  for (const path of ['components/Navbar.tsx', 'pages/FirebaseAccount.tsx']) {
    assert.match(read(path), /sessionTimerDelay\(deadline\)/, path)
    assert.doesNotMatch(read(path), /Math\.max\(500, deadline/, path + ' still uses the raw delay')
  }
})

// ---- The contact and help page: no on-page topic list, a short contact form, a WhatsApp tick on every enquiry form (owner, 21 Dec) ----
const TICK = 'This is my WhatsApp number. Send me updates about this request here.'

test('the contact page has no list of topic links, and each topic opens alone on its own route', async () => {
  globalThis.window = { location: { hostname: 'shop.test' } }
  const { InfoPage } = await vite.ssrLoadModule('/src/pages/InfoPage.tsx').finally(() => { delete globalThis.window })
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  const { getSeoPage } = await vite.ssrLoadModule('/shared/seo.ts')
  const page = route => renderToString(createElement(MemoryRouter, null, createElement(InfoPage, { page: route })))
  // These two pages show the words people search for; the topic's title stays the subject of the enquiry.
  const heading = (route, topic) => ['bulk-enquiry', 'festival-preorders'].includes(route) ? getSeoPage(route).heading : topic.title
  const contact = page('contact')
  assert.doesNotMatch(contact, /<details|ks-info-help/)
  assert.equal(contact.match(/<nav aria-label="On this page"[\s\S]*?<\/nav>/)[0].match(/<a /g).length, 1 + Object.keys(topics).length, 'the buttons above stay')
  assert.match(contact, /Have a question about an order, a gift box or a bulk order\? Send us a message or call the shop\./)
  for (const [route, topic] of Object.entries(topics)) {
    const html = page(route)
    assert.match(html, new RegExp('<section[^>]* id="info-' + route + '"[^>]*>\\s*<h2[^>]*>' + heading(route, topic).replace(/[()?]/g, '\\$&') + '</h2>'), route)
    for (const [key, other] of Object.entries(topics).filter(([key]) => key !== route)) assert.doesNotMatch(html, new RegExp('<h2[^>]*>' + heading(key, other) + '</h2>'), route + ' shows only its own topic')
    for (const [, , id] of topic.entries.filter(entry => entry[2])) assert.match(html, new RegExp('<h3 id="' + id + '"'), route + ' keeps its #' + id + ' link target')
  }
})

test('the contact section has a Send us a message form: name, phone, message, an unticked WhatsApp box; the other enquiry forms have the box too', async () => {
  // The inbox switch is read when the enquiry client loads: load a local copy with it on, then drop it.
  vite.moduleGraph.invalidateAll()
  globalThis.window = { location: { hostname: 'localhost' } }
  const { InfoPage } = await vite.ssrLoadModule('/src/pages/InfoPage.tsx').finally(() => { delete globalThis.window; vite.moduleGraph.invalidateAll() })
  const page = route => renderToString(createElement(MemoryRouter, null, createElement(InfoPage, { page: route })))
  const contact = page('contact')
  assert.match(contact, /<h2[^>]*>Send us a message<\/h2>/)
  for (const name of ['name', 'phone', 'message']) assert.match(contact, new RegExp('<(input|textarea)[^>]* name="' + name + '"'), name)
  assert.doesNotMatch(contact, /name="email"|name="topic"|<legend>Location/, 'no email, topic or location on the short form')
  // The box is off the page until the server says WhatsApp is on (the captcha settings carry it), so it is hidden on first render.
  for (const route of ['contact', 'grievance', 'bulk-enquiry', 'festival-preorders']) assert.doesNotMatch(page(route), /whatsapp-opt-in/, route + ': hidden until the server offers WhatsApp')
  const { WhatsAppTick } = await vite.ssrLoadModule('/src/components/WhatsAppTick.tsx')
  const box = renderToString(createElement(WhatsAppTick, { checked: false, onChange() {} }))
  assert.ok(/<input[^>]*name="whatsapp-opt-in"/.test(box) && !/<input[^>]*checked/.test(box), 'unticked by default')
  assert.ok(box.replace(/<[^>]+>/g, '').includes(TICK))
})

test('an enquiry posts its type and WhatsApp choice, and the thank-you line carries the request number and the WhatsApp note', async () => {
  globalThis.window = { location: { hostname: 'shop.test' } }
  const client = await vite.ssrLoadModule('/src/data/inquiryClient.ts').finally(() => { delete globalThis.window })
  assert.equal(client.enquirySentText('SKS-12', false), 'Thank you! We have received your request. Your request number is SKS-12.')
  assert.equal(client.enquirySentText('SKS-12', true), 'Thank you! We have received your request. Your request number is SKS-12. We have also sent this to you on WhatsApp.')
  const realFetch = globalThis.fetch
  let sent
  let answer = { data: { reference: 'SKS-12', whatsappQueued: true } }
  globalThis.fetch = async (url, init) => { sent = { url, body: JSON.parse(init.body) }; return new Response(JSON.stringify(answer), { status: 201, headers: { 'content-type': 'application/json' } }) }
  try {
    const result = await client.sendInquiry({ type: 'contact', name: 'Asha', phone: '+919876543210', message: 'Hello', whatsappOptIn: true }, 'key-1', 't')
    assert.deepEqual(result, { reference: 'SKS-12', whatsappQueued: true, emailQueued: false })
    assert.equal(sent.url, '/api/v1/inquiries')
    assert.deepEqual([sent.body.type, sent.body.whatsappOptIn, sent.body.phone, 'subject' in sent.body], ['contact', true, '+919876543210', false], 'the contact form sends no subject')
    answer = { data: { reference: 'SKS-13' } }
    assert.deepEqual(await client.sendInquiry({ name: 'A', email: 'a@b.co', subject: 'Bulk', message: 'm', whatsappOptIn: false }, 'key-2'), { reference: 'SKS-13', whatsappQueued: false, emailQueued: false })
  } finally { globalThis.fetch = realFetch }
  const page = readFileSync(new URL('../src/pages/InfoPage.tsx', import.meta.url), 'utf8')
  assert.match(page, /type: 'contact'/)
  assert.doesNotMatch(page, /type: topic\.request/, 'the other forms send no type: the server rejects unknown fields')
  assert.equal(page.match(/whatsappOptIn/g).length >= 2, true)
  assert.equal(page.match(/enquirySentText\(/g).length, 2, 'both forms use the same thank-you line')
})

// ---- The WhatsApp code check at checkout (owner, 21 Dec) ----
test('every code-check refusal has its plain sentence, with the minutes or tries the server gives', async () => {
  const { verifyErrorText, VERIFY_LINE, INDIA_ONLY_TEXT } = await vite.ssrLoadModule('/src/data/whatsappVerify.ts')
  assert.equal(VERIFY_LINE, 'Verify your WhatsApp number, or untick the box.')
  assert.equal(INDIA_ONLY_TEXT, 'WhatsApp updates work only for Indian (+91) numbers.')
  const words = {
    INVALID_PHONE: 'Check the phone number.',
    WHATSAPP_OFF: 'WhatsApp messages are not available right now. Untick the box to continue.',
    WHATSAPP_SEND_FAILED: 'We could not send the code. Check that this number uses WhatsApp.',
    CODE_EXPIRED: 'The code expired. Send a new one.',
    TOO_MANY_ATTEMPTS: 'Too many wrong tries. Send a new code.',
    WHATSAPP_NOT_VERIFIED: VERIFY_LINE,
    WHATSAPP_INDIA_ONLY: INDIA_ONLY_TEXT,
  }
  for (const [code, text] of Object.entries(words)) assert.equal(verifyErrorText(code, {}), text, code)
  assert.equal(verifyErrorText('TOO_MANY_CODES', { retryAfterSeconds: 600 }), 'Too many codes. Try again in 10 minutes.')
  assert.equal(verifyErrorText('TOO_MANY_CODES', { retryAfterSeconds: 61 }), 'Too many codes. Try again in 2 minutes.', 'rounds up')
  assert.equal(verifyErrorText('TOO_MANY_CODES', { retryAfterSeconds: 30 }), 'Too many codes. Try again in 1 minute.')
  assert.equal(verifyErrorText('TOO_MANY_CODES', { retryAfterSeconds: 90 * 60 }), 'Too many codes. Try again in 90 minutes.')
  assert.equal(verifyErrorText('TOO_MANY_CODES', { retryAfterSeconds: 90 * 60 + 1 }), 'Too many codes. Try again in about 2 hours.')
  assert.equal(verifyErrorText('TOO_MANY_CODES', { retryAfterSeconds: 1439 * 60 }), 'Too many codes. Try again in about 24 hours.')
  assert.match(readFileSync(new URL('../src/pages/InfoPage.css', import.meta.url), 'utf8'), /\.ks-info-captcha \.ks-captcha-status \{ min-height: 1lh; \}/, 'Send stays put when the security check passes')
  assert.equal(verifyErrorText('WRONG_CODE', { triesLeft: 2 }), 'Wrong code. 2 tries left.')
  assert.equal(verifyErrorText('WRONG_CODE', { triesLeft: 1 }), 'Wrong code. 1 try left.')
  assert.equal(verifyErrorText('SOMETHING_NEW', {}), undefined, 'an unknown code falls back to the server message')
})

test('sending and checking a code post the phone with the admin-style headers and CSRF, and return what the server says', async () => {
  const { startCode, checkCode } = await vite.ssrLoadModule('/src/data/whatsappVerify.ts')
  const realFetch = globalThis.fetch
  const seen = []
  let reply = { status: 202, body: { data: { resendInSeconds: 45 } } }
  globalThis.fetch = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } }) }
  try {
    assert.deepEqual(await startCode('+919000000000', 'csrf-1'), { resendInSeconds: 45 })
    assert.equal(seen[0].url, '/api/v1/whatsapp/verify/start')
    assert.equal(seen[0].init.method, 'POST')
    assert.equal(seen[0].init.body, '{"phone":"+919000000000"}')
    assert.equal(seen[0].init.headers['X-CSRF-Token'], 'csrf-1')
    assert.equal(seen[0].init.headers['X-SKS-Auth'], '1')
    reply = { status: 200, body: { data: { verified: true } } }
    await checkCode('+919000000000', '123456', 'csrf-1')
    assert.equal(seen[1].url, '/api/v1/whatsapp/verify/check')
    assert.equal(seen[1].init.body, '{"phone":"+919000000000","code":"123456"}')
    reply = { status: 422, body: { error: { code: 'WRONG_CODE', message: 'raw', details: { triesLeft: 3 } } } }
    await assert.rejects(checkCode('+919000000000', '000000', 'csrf-1'), { message: 'Wrong code. 3 tries left.' })
    reply = { status: 429, body: { error: { code: 'TOO_MANY_CODES', message: 'raw', details: { retryAfterSeconds: 120 } } } }
    await assert.rejects(startCode('+919000000000', 'csrf-1'), { message: 'Too many codes. Try again in 2 minutes.' })
    reply = { status: 500, body: { error: { code: 'ODD', message: 'The server said this.' } } }
    await assert.rejects(startCode('+919000000000', 'csrf-1'), { message: 'The server said this.' })
  } finally { globalThis.fetch = realFetch }
})

test('the code box: Send code stays off until the phone is valid, the code field is a 6-digit one-time-code box, a verified number shows the tick line', async () => {
  const { WhatsAppVerify } = await vite.ssrLoadModule('/src/components/WhatsAppVerify.tsx')
  const view = props => renderToString(createElement(WhatsAppVerify, { phone: '9000000000', csrfToken: 't', verified: false, onVerified() {}, ...props }))
  const send = html => html.match(/<button[^>]*>Send code on WhatsApp<\/button>/)?.[0] ?? ''
  assert.ok(send(view({})) && !/disabled/.test(send(view({}))), 'a valid number can send')
  for (const phone of ['', '12345', '5000000000', '90000000001']) assert.match(send(view({ phone })), /disabled/, 'not valid: ' + phone)
  assert.doesNotMatch(view({}), /one-time-code/, 'no code box before a code is sent')
  const done = view({ verified: true })
  assert.ok(done.replace(/<[^>]+>/g, '').includes('✓ WhatsApp number verified'))
  assert.doesNotMatch(done, /Send code on WhatsApp/)
  const source = readFileSync(new URL('../src/components/WhatsAppVerify.tsx', import.meta.url), 'utf8')
  for (const piece of ['inputMode="numeric"', 'autoComplete="one-time-code"', 'maxLength={6}', '>Verify<', 'Resend code', 'aria-live="polite"'])
    assert.ok(source.includes(piece), piece)
})

test('a number checked before needs no code: asked once it is complete, and only a clear yes counts', async () => {
  const { knownNumber, knownEnquiryNumber } = await vite.ssrLoadModule('/src/data/whatsappVerify.ts')
  const realFetch = globalThis.fetch, asked = []
  const answer = (status, body) => { globalThis.fetch = async (url, options) => { asked.push([url, options.headers, options.body]); return new Response(JSON.stringify(body), { status }) } }
  try {
    answer(200, { data: { verified: true } })
    assert.equal(await knownNumber('+919000000000', 'csrf-1'), true)
    assert.equal(await knownEnquiryNumber('+919000000000'), true)
    assert.deepEqual(asked.map(([url]) => url), ['/api/v1/whatsapp/verify/known', '/api/v1/inquiries/whatsapp/known'])
    assert.equal(asked[0][1]['X-CSRF-Token'], 'csrf-1')
    assert.equal(asked[1][1]['X-Inquiry-Request'], '1')
    assert.equal(asked[1][2], '{"phone":"+919000000000"}')
    for (const [status, body] of [[200, { data: { verified: false } }], [200, {}], [429, { error: { code: 'RATE_LIMITED' } }], [500, null]]) {
      answer(status, body)
      assert.equal(await knownNumber('+919000000000', 't'), false, String(status))
      assert.equal(await knownEnquiryNumber('+919000000000'), false, String(status))
    }
    globalThis.fetch = async () => { throw new TypeError('offline') }
    assert.equal(await knownEnquiryNumber('+919000000000'), false)
  } finally { globalThis.fetch = realFetch }
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  const box = read('components/WhatsAppVerify.tsx')
  assert.match(box, /if \(!ask \|\| verified \|\| !calls\.known \|\| !indianMobileOk\(phone\)\) return/)
  assert.match(box, /if \(status === 'verified'\) \{ passed\.current = true; onVerified\(\); return \}/, 'a known number is sent no code')
  assert.match(read('pages/InfoPage.tsx'), /known: knownEnquiryNumber/)
  assert.match(read('pages/CustomerCommerce.tsx'), /function numberRefused\(\) \{\s+setRefusedPhone\(contact\)\s+setVerifiedPhone\(''\)/, 'a refused order takes the tick away')
  // Button or tick line, the box is as high: the checkout's paragraph margins don't reach into it, and no wait line shows while asking.
  const css = read('components/WhatsAppVerify.css')
  assert.match(css, /min-height: 54px/)
  assert.match(css, /\.ks-wa-verify > p\[aria-live\] \{ margin: 0; \}/)
  assert.match(box, /const waiting = !asking && indianMobileOk\(phone\) \? waitText : ''/)
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  const words = topic => topics[topic].entries.map(entry => entry[1]).join(' ')
  for (const piece of ['__Host-sks_wa_device', 'strictly necessary', 'Kept for 180 days.']) assert.ok(words('cookies').includes(piece), piece)
  assert.match(words('privacy'), /we remember that check for 180 days, so we don’t ask you again/)
})

test('the code buttons look like buttons, and the security check line keeps its room after the tick', async () => {
  const { WhatsAppVerify } = await vite.ssrLoadModule('/src/components/WhatsAppVerify.tsx')
  const view = props => renderToString(createElement(WhatsAppVerify, { phone: '9000000000', verified: false, onVerified() {}, waitText: 'Tick the security check below, then send the code.', ...props }))
  for (const [canStart, held] of [[false, false], [true, true]]) {
    const html = view({ canStart })
    assert.match(html, /<button type="button" class="button button-primary"/)
    assert.ok(html.includes('Tick the security check below, then send the code.'), 'the line is there in both states')
    assert.equal(html.includes('ks-wa-held'), held, 'and only out of sight once the check has passed')
  }
  assert.ok(!view({ phone: '90000', canStart: true }).includes('Tick the security check'))
  const read = path => readFileSync(new URL('../src/components/' + path, import.meta.url), 'utf8')
  assert.match(read('WhatsAppVerify.tsx'), /className="button button-outline" disabled=\{busy \|\| !canStart \|\| wait > 0\}/, 'Resend code has a frame')
  assert.match(read('WhatsAppVerify.css'), /\.ks-wa-held \{ visibility: hidden; \}/)
})

test('the shop says it sends email, not WhatsApp: before paying and after, and the admin sees what was mailed', async () => {
  const { OrderLandingView, ConfirmationMailLine } = await vite.ssrLoadModule('/src/pages/OrderLanding.tsx')
  const line = '<p>We send your order confirmation and updates by email to the Google address you signed in with. Please look in Spam too.</p>'
  const page = stage => renderToString(createElement(MemoryRouter, null, createElement(OrderLandingView, {
    order: { id: 'abcd1234-0000-4000-8000-000000000000', stage, totalPaise: 50000, deliveryAddress: { email: 'asha@example.com' } }, now: 0 }))).replaceAll('<!-- -->', '')
  assert.ok(page('confirmed').includes(line))
  assert.ok(!page('confirmed').includes('asha@example.com'), 'the order’s Email box is not where the mail goes')
  assert.ok(!page('pending').includes('order confirmation to'), 'no promise before the order is paid')
  assert.equal(renderToString(createElement(ConfirmationMailLine)), line)
  assert.match(readFileSync(new URL('../src/pages/CustomerCommerce.tsx', import.meta.url), 'utf8'), /<ConfirmationMailLine \/>\s+\{postgresCheckoutEnabled \? <PostgresCheckoutPayment/, 'right before paying')

  // The shop sends nothing on WhatsApp. The customer may still write to it there, and the feature's privacy words stay.
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  const { deliveryPage } = await vite.ssrLoadModule('/shared/deliveryPage.ts')
  const { publicPages } = await vite.ssrLoadModule('/shared/seo.ts')
  const said = JSON.stringify([topics.faq, topics.shipping, topics.returns, topics.terms, deliveryPage, publicPages])
  assert.doesNotMatch(said.replaceAll('call or WhatsApp us with your choice', ''), /whats ?app/i)
  for (const words of [/a message when a payment did not go through, and a 6-digit code when your sweets have arrived, to the Google address/, /We keep that code only in a form that nobody can read\./, /so this data leaves India\./, /email address, first name, order number, sweets, amounts, delivery dates, courier name, tracking number, the 6-digit code and, for a delivery charge, its payment link,/, /Resend is a company in the USA\. It stores a copy of these emails there for 30 days\./, /For every new message from a form on this site, that inbox also gets an email through Resend with the request number, the topic and the time\. It never has your name or anything you typed\./]) assert.match(JSON.stringify(topics.privacy), words)
})

test('the hand-sent WhatsApp link of an order is hidden only while its mail is waiting or sent', async () => {
  const { AdminCourierCharge, MarkSent, mailed, mailComing } = await vite.ssrLoadModule('/src/pages/AdminCourierCharge.tsx')
  const { AdminCancelRefund, confirmedChat } = await vite.ssrLoadModule('/src/pages/AdminCancelRefund.tsx')
  const order = { reference: 'abcd1234-0000-4000-8000-000000000000', recipient: 'Asha', contact: '919876543210', totalPaise: 50000 }
  const html = (component, extra, more) => renderToString(createElement(component, { order: { ...order, ...extra }, csrfToken: 't', changed() {}, ...more }))
  // What the server has for that mail: nothing (email off), no row yet, or a row.
  const states = kind => [undefined, {}, { [kind]: 'queued' }, { [kind]: 'sent' }, { [kind]: 'failed' }]
  const hidden = [false, false, true, true, false]
  assert.deepEqual(states('order_confirmed').map(emails => mailed(emails, 'order_confirmed')), hidden)
  // Just done on this page: the server has no row yet, but it is about to mail it.
  assert.deepEqual(states('order_on_its_way').map(emails => mailComing(emails, 'order_on_its_way')), [false, true, true, true, false])

  assert.deepEqual(states('order_confirmed').map(emails => confirmedChat({ ...order, emails }) === null), hidden)
  assert.deepEqual(states('order_cancelled').map(emails => !html(AdminCancelRefund, { emails, cancel: { at: null, refundPaise: 40000, keptPaise: 10000 }, refunds: [] }).includes('wa.me')), hidden)

  const sent = (emails, extra) => html(MarkSent, { emails, sentAt: '2026-12-30T05:00:00.000Z', dispatch: { at: 'then', courier: 'DTDC', tracking: 'X1' }, ...extra })
  assert.equal(sent(undefined), '', 'email off: as before')
  // E-mail possible: the button replaces the hand link, and says "again" once such a mail is waiting or gone.
  for (const emails of [{}, { order_on_its_way: 'failed' }]) assert.match(sent(emails), />Send: order is on the way<\/button>/)
  for (const state of ['queued', 'sent']) assert.match(sent({ order_on_its_way: state }), />Send again: order is on the way<\/button>/)
  assert.doesNotMatch(sent({}, { whatsappMessages: { enabled: false, status: {} } }), /wa\.me/)

  const charge = (emails, status = 'SENT') => html(AdminCourierCharge, { emails, deliveryChargeStatus: status, deliveryChargePaise: 10300, deliveryLinkUrl: 'https://rzp.io/i/abc' })
  assert.match(charge(undefined), />Delivery charge on WhatsApp</)
  assert.doesNotMatch(charge(undefined), />Open WhatsApp</)
  assert.match(charge({}), />Send the delivery charge</)
  assert.match(charge({}), />Open WhatsApp</)
  assert.doesNotMatch(charge({}, 'NONE'), />Open WhatsApp</, 'no link made yet')
  for (const state of ['queued', 'sent']) assert.doesNotMatch(charge({ delivery_charge: state }), /WhatsApp/)
  assert.match(charge({ delivery_charge: 'failed' }), />Open WhatsApp</)

  const source = name => readFileSync(new URL('../src/pages/' + name, import.meta.url), 'utf8')
  assert.match(source('AdminCourierCharge.tsx'), /The customer gets it by email in a minute\./)
  assert.match(source('AdminCourierCharge.tsx'), /mailComing\(order\.emails, 'order_on_its_way'\)/)
  assert.match(source('AdminCancelRefund.tsx'), /mailComing\(order\.emails, 'order_cancelled'\)/)
  assert.match(source('AdminPage.tsx'), /<AdminCourierCharge[^\n]*\n[^\n]*emails: order\.emails/, 'the card hands the emails to the delivery charge box')
})

test('a form tells a signed-in sender that the request number is emailed too, and asks a guest to sign in first', async () => {
  const { EnquiryMailLine, InfoPage } = await vite.ssrLoadModule('/src/pages/InfoPage.tsx')
  const client = await vite.ssrLoadModule('/src/data/inquiryClient.ts')
  const line = (on, signedIn) => renderToString(createElement(MemoryRouter, null, createElement(EnquiryMailLine, { on, signedIn })))
  assert.match(line(true, true), />We also email your request number to the address you signed in with\.<\/p>/)
  assert.match(line(true, false), /Want your request number by email too\? (?:<!-- -->)?<a [^>]*href="\/account"[^>]*>Sign in<\/a>(?:<!-- -->)? first\./)
  assert.equal(line(true, undefined), '', 'not known yet: no line')
  for (const signedIn of [true, false, undefined]) assert.equal(line(false, signedIn), '', 'customer emails off: no line')
  assert.match(readFileSync(new URL('../src/pages/InfoPage.css', import.meta.url), 'utf8'), /\.ks-mail-signin \{[^}]*min-height: 44px/)

  assert.equal(client.enquirySentText('SKS-12', false, true), 'Thank you! We have received your request. Your request number is SKS-12. We are also sending it to your email. Please look in Spam too.')
  assert.equal(client.enquirySentText('SKS-12', true, true), 'Thank you! We have received your request. Your request number is SKS-12. We have also sent this to you on WhatsApp. We are also sending it to your email. Please look in Spam too.')
  const real = globalThis.fetch
  try {
    for (const [extra, emailQueued] of [[{}, false], [{ emailQueued: false }, false], [{ emailQueued: true }, true]]) {
      globalThis.fetch = async () => new Response(JSON.stringify({ data: { reference: 'SKS-12', ...extra } }))
      assert.equal((await client.sendInquiry({ name: 'Asha', message: 'Hello' }, 'key')).emailQueued, emailQueued)
    }
  } finally { globalThis.fetch = real }

  const source = name => readFileSync(new URL('../src/' + name, import.meta.url), 'utf8')
  const page = source('pages/InfoPage.tsx')
  assert.equal(page.match(/<RequiredNote \/>\s*<EnquiryMailLine on=\{captcha\.email\} signedIn=\{signedIn\} \/>/g)?.length, 2, 'both forms, above the fields')
  assert.equal(page.match(/enquirySentText\(sent\.reference, sent\.whatsappQueued, sent\.emailQueued\)/g)?.length, 2)
  assert.match(source('components/InquiryCaptcha.tsx'), /setEmail\(data\?\.email === true\)/)
  assert.match(source('components/Navbar.tsx'), /setSignedIn\(/, 'the nav shares what it already asked')
  assert.doesNotMatch(page, /auth\/me/, 'no second request')
  const privacy = renderToString(createElement(MemoryRouter, null, createElement(InfoPage, { page: 'privacy' })))
  assert.match(privacy, /When you are signed in and send a form, we link it to your account and also email you at the address you signed in with, through Resend in the same way\. That email has your first name, the request number, the topic and the time, never what you typed\./)
  // The promise is written once: the page shows it and the server's receipt reads the same words.
  const { GRIEVANCE_PROMISE, topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  assert.equal(GRIEVANCE_PROMISE, 'We acknowledge your concern within 48 hours and resolve it within one month.')
  assert.ok(topics.grievance.entries.some(([, text]) => text === GRIEVANCE_PROMISE))
  assert.equal(source('../shared/supportTopics.ts').match(/within 48 hours and resolve it within one month/g).length, 1)
})

test('the order page says how many WhatsApp codes the last 24 hours used, and warns in amber from 100', async () => {
  globalThis.window = { location: { hostname: 'shop.test' } }
  const { codesTodayLine } = await vite.ssrLoadModule('/src/pages/AdminPage.tsx').finally(() => { delete globalThis.window })
  assert.equal(codesTodayLine(undefined), null, 'WhatsApp off, or the count unreadable: no line')
  assert.deepEqual(codesTodayLine({ today: 12, limit: 170 }), { warn: false, text: 'WhatsApp codes used in 24 hours: 12 of 170' })
  assert.equal(codesTodayLine({ today: 99, limit: 170 }).warn, false)
  for (const today of [100, 104]) assert.deepEqual(codesTodayLine({ today, limit: 170 }), { warn: true, text: `WhatsApp codes used in 24 hours: ${today} of 170. When all are used, new customers must call to order.` })
  for (const today of [170, 171]) assert.deepEqual(codesTodayLine({ today, limit: 170 }), { warn: true, text: 'All 170 WhatsApp codes are used. New customers must call to order. Codes start again within 24 hours.' })
  const admin = readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8')
  assert.match(admin, /\{codesLine && <p /)
  assert.match(admin, /setCodesToday\(whatsappCodes\)/)
})

test('while WhatsApp is on only a buyer with a checked number can order: everyone sees the check, with the call line always there', async () => {
  globalThis.window = { location: { hostname: 'shop.test' } }
  const { BuyerNumberCheck, CHECK_FIRST } = await vite.ssrLoadModule('/src/components/BuyerNumberCheck.tsx').finally(() => { delete globalThis.window })
  const view = props => renderToString(createElement(BuyerNumberCheck, { phone: '9000000000', csrfToken: 't', verified: false, onVerified() {}, ...props })).replaceAll('<!-- -->', '')
  const waiting = view({})
  assert.match(waiting, /<div class="cc-number-check" id="buyer-number-check" role="group" tabindex="-1" aria-labelledby="buyer-number-title">/)
  assert.match(waiting, /<h3 id="buyer-number-title">Check your WhatsApp number<\/h3>/)
  assert.ok(waiting.includes('We send you a code on WhatsApp. You need it only once for this number.'))
  assert.match(waiting, /No WhatsApp\? Call us to order: <a href="tel:\+917603945699">7603-945699<\/a>/)
  assert.match(waiting, /<button[^>]*disabled=""[^>]*>Send code on WhatsApp/, 'no code before the security check has passed')
  assert.doesNotMatch(waiting, /role="alert"|type="checkbox"/, 'no tick, and no message before it is needed')
  assert.match(view({ problem: CHECK_FIRST }), /<p role="alert" class="cc-number-problem">Check your WhatsApp number with the code first\.<\/p>/)
  const done = view({ verified: true })
  assert.match(done, /aria-label="WhatsApp number"/)
  assert.match(done, /<p tabindex="-1" aria-live="polite" class="ks-wa-verified">✓ WhatsApp number verified<\/p>/, 'focus can go to the tick line')
  assert.doesNotMatch(done, /Send code on WhatsApp|ks-wa-security|<h3|We send you a code|Call us to order|role="alert"/, 'once checked, only the tick line is left')
  const verify = readFileSync(new URL('../src/components/WhatsAppVerify.tsx', import.meta.url), 'utf8')
  assert.match(verify, /if \(verified && passed\.current\) \{ passed\.current = false; line\.current\?\.focus\(\) \}/)
  assert.match(verify, /await calls\.check\(full, code\); passed\.current = true; onVerified\(\)/)

  const { startCode } = await vite.ssrLoadModule('/src/data/whatsappVerify.ts')
  const realFetch = globalThis.fetch
  let headers
  globalThis.fetch = async (_url, options) => { headers = options.headers; return new Response(JSON.stringify({ data: { status: 'sent' } }), { status: 202 }) }
  try {
    await startCode('+919000000000', 'csrf-1', 'tok-9')
    assert.equal(headers['X-Captcha-Token'], 'tok-9')
  } finally { globalThis.fetch = realFetch }

  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  const commerce = read('pages/CustomerCommerce.tsx')
  assert.match(commerce, /if \(offerWhatsApp && !waVerified\) return askForNumber\(\)/, 'the order goes no further without the check')
  assert.match(commerce, /\{offerWhatsApp && <BuyerNumberCheck /, 'gift or not, and nothing at all while WhatsApp is off')
  assert.match(commerce, /onSent=\{\(\) => setAskedPhone\(null\)\}/, 'the red line goes once a code is sent')
  assert.match(commerce, /code === 'WHATSAPP_NOT_VERIFIED'\) return numberRefused\(\)/, 'the shop-confirms order ends in the same place')
  assert.match(commerce, /whatsAppRefused=\{numberRefused\}/)
  assert.match(read('pages/PostgresCheckoutPayment.tsx'), /code === 'WHATSAPP_NOT_VERIFIED'\) whatsAppRefused\?\.\(\)/)
  assert.doesNotMatch(commerce, /verify=\{/, 'the message tick is its own free choice')
  assert.match(commerce, /const \[whatsApp, setWhatsApp\] = useState\(false\)/, 'and is never ticked for the buyer')
  assert.match(commerce, /const needsReceiver = offerWhatsApp && gift/)
  assert.match(commerce, /receiverContact: needsReceiver \? '\+91' \+ receiver : undefined/)
  assert.match(commerce, /name="receiverContact" required/)
  assert.match(commerce, /note="Give us this number only with the receiver’s permission\."/)
  const admin = read('pages/AdminPage.tsx')
  assert.match(admin, /whatsappChecked && <> · WhatsApp number checked<\/>/)
  assert.match(admin, /<dt>Receiver’s phone number<\/dt>/)
  globalThis.window = { location: { hostname: 'shop.test' } }
  const { chatName } = await vite.ssrLoadModule('/src/pages/AdminPage.tsx').finally(() => { delete globalThis.window })
  assert.equal(chatName({ recipient: 'Meena', receiverContact: '+919000000001' }), undefined, 'the chat goes to the buyer')
  assert.equal(chatName({ recipient: 'Meena' }), 'Meena')
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  assert.ok(topics.privacy.entries.some(([, words]) => words.includes('the receiver’s name, phone number and address, and use them only for the delivery')))
})

test('an enquiry with the WhatsApp box ticked and a non-+91 country says why and does not send', () => {
  const page = readFileSync(new URL('../src/pages/InfoPage.tsx', import.meta.url), 'utf8')
  assert.equal(page.match(/INDIA_ONLY_TEXT/g).length >= 3, true, 'both forms refuse on submit')
  assert.equal(page.match(/!isIndia\(place\.country\)/g).length >= 4, true)
})

test('the footer on every page and the contact page both say the shop is a unit of SHAKSHA GROUP LLP', async () => {
  const { legalLine } = await vite.ssrLoadModule('/shared/storeLocation.ts')
  assert.equal(legalLine, 'Sri Kanagadhara Sweets is a unit of SHAKSHA GROUP LLP.')
  const { SiteFooter } = await vite.ssrLoadModule('/src/components/SiteFooter.tsx')
  globalThis.window = { location: { hostname: 'shop.test' } }
  const { InfoPage } = await vite.ssrLoadModule('/src/pages/InfoPage.tsx').finally(() => { delete globalThis.window })
  const footer = renderToString(createElement(MemoryRouter, null, createElement(SiteFooter, { onNavigate: () => {} })))
  assert.match(footer, /Sri Kanagadhara Sweets is a unit of SHAKSHA GROUP LLP\./, 'the footer shows the line')
  const contact = renderToString(createElement(MemoryRouter, null, createElement(InfoPage, { page: 'contact' })))
  const near = contact.match(/<address>[\s\S]*?<\/address>[\s\S]{0,400}/)[0]
  assert.match(near, /Sri Kanagadhara Sweets is a unit of SHAKSHA GROUP LLP\./, 'the contact page shows the line next to the address')
  // The owner gave only the name: no registration, GST or registered-address text is added.
  assert.doesNotMatch(footer + contact, /GSTIN|LLPIN|registered (office|address)/i)
})

// ---- Contact and help in two columns (owner, 22 Dec): links, text and shop details on the left, the form on the right ----
test('on all ten routes the links, the topic text and the shop details come first, then the form, in one left column and one right', async () => {
  vite.moduleGraph.invalidateAll()
  globalThis.window = { location: { hostname: 'localhost' } }
  const { InfoPage } = await vite.ssrLoadModule('/src/pages/InfoPage.tsx').finally(() => { delete globalThis.window; vite.moduleGraph.invalidateAll() })
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  const own = ['grievance', 'bulk-enquiry', 'festival-preorders']
  const routes = ['contact', ...Object.keys(topics)]
  assert.equal(routes.length, 10)
  for (const route of routes) {
    const html = renderToString(createElement(MemoryRouter, null, createElement(InfoPage, { page: route })))
    const at = text => html.indexOf(text)
    const nav = at('<nav aria-label="On this page"'), details = at('id="info-contact-title"'), form = at('class="ks-info-form"')
    assert.ok(nav > 0 && details > 0 && form > 0, route + ' has links, shop details and a form')
    assert.ok(nav < details && details < form, route + ': links, then shop details, then the form')
    if (route !== 'contact') assert.ok(nav < at('id="info-' + route + '"') && at('id="info-' + route + '"') < details, route + ': links, then the topic text, then shop details')
    else assert.ok(!/ks-info-help/.test(html) && html.slice(nav, details).replace(/<[^>]+>/g, '').length < 300, 'on /contact the shop details follow the links directly')
    // The links and the text share the left column; the form is its own column.
    assert.match(html, /<div class="ks-info-main">\s*<nav aria-label="On this page"/, route + ': the links open the left column')
    assert.equal(html.match(/<form /g).length, 1, route + ' has one form')
    const heading = html.slice(form).match(/<h2[^>]*>([^<]+)<\/h2>/)[1]
    assert.equal(heading, own.includes(route) ? 'Write to us' : 'Send us a message', route + ' form heading')
    assert.doesNotMatch(html, /ks-info-grid--solo/, route)
  }
  const css = readFileSync(new URL('../src/pages/InfoPage.css', import.meta.url), 'utf8')
  assert.match(css, /\.ks-info-form \{[^}]*grid-row: 1;/, 'the form column is level with the top of the left one')
  assert.match(css, /\.ks-info-main \{[^}]*min-width: 0/, 'the left column cannot push the page sideways')
})

test('the help forms use the checkout\'s own WhatsApp box, field classes and sizes, not a copy', async () => {
  vite.moduleGraph.invalidateAll()
  globalThis.window = { location: { hostname: 'localhost' } }
  const { InfoPage } = await vite.ssrLoadModule('/src/pages/InfoPage.tsx').finally(() => { delete globalThis.window; vite.moduleGraph.invalidateAll() })
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
  const { WhatsAppTick } = await vite.ssrLoadModule('/src/components/WhatsAppTick.tsx')
  for (const route of ['contact', 'grievance']) {
    const html = renderToString(createElement(WhatsAppTick, { checked: false, onChange() {} })) + route
    assert.match(html, /<div class="cc-whatsapp"><label class="cc-check"><input name="whatsapp-opt-in" type="checkbox"/, route + ': the checkout box')
    assert.match(html, /<p id="whatsapp-opt-in-hint" class="ks-field-hint">Only messages about this request, from Sri Kanagadhara Sweets\.<\/p>/, route)
    assert.doesNotMatch(html, /ks-whatsapp-tick/, route + ': no second copy of the box')
  }
  // One component, one set of rules: the checkout re-exports the shared box, and the checkout's rules also reach the help page.
  assert.match(read('src/pages/CustomerCommerce.tsx'), /import \{ WhatsAppOptIn \} from '\.\.\/components\/WhatsAppOptIn'/)
  assert.doesNotMatch(read('src/pages/CustomerCommerce.tsx'), /export function WhatsAppOptIn/)
  // The box's rules travel with it: the checkout's stylesheet is a separate lazy chunk that a direct visit to /contact never loads.
  assert.match(read('src/components/WhatsAppOptIn.tsx'), /import '\.\/WhatsAppOptIn\.css'/)
  const css = read('src/components/WhatsAppOptIn.css')
  for (const rule of ['\\.cc-check \\{', 'input\\[type="checkbox"\\] \\{', '\\.cc-whatsapp > \\.ks-field-hint \\{']) assert.match(css, new RegExp(':is\\(\\.customer-commerce, \\.ks-info\\) [^{]*' + rule), rule)
  assert.doesNotMatch(read('src/pages/CustomerCommerce.css'), /\.cc-check \{|\.cc-whatsapp \.ks-field-hint|input\[type="checkbox"\] \{/, 'no second copy in the checkout stylesheet')
  assert.doesNotMatch(read('src/pages/InfoPage.css'), /ks-whatsapp-tick|position: sticky|overflow: auto/, 'no copied box rules, and no form scrolling inside its own box')
  // The country-code button no longer makes the phone row 1 px taller than the other boxes.
  assert.match(read('src/components/CountryPicker.css'), /\.ks-country-button \{[^}]*min-height: calc\(var\(--field-height\) - 2px\)/)
})

// ---- The WhatsApp code check on the Contact and help forms (owner, 22 Dec) ----
test('a help form sends a code with the security token and checks it without one; no CSRF headers, the inquiry ones instead', async () => {
  const { startEnquiryCode, checkEnquiryCode } = await vite.ssrLoadModule('/src/data/whatsappVerify.ts')
  const realFetch = globalThis.fetch
  const seen = []
  let reply = { status: 202, body: { data: { status: 'sent', verificationId: 'v-1', resendInSeconds: 60 } } }
  globalThis.fetch = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } }) }
  try {
    assert.deepEqual(await startEnquiryCode('+919000000000', 'tok-1'), { status: 'sent', verificationId: 'v-1', resendInSeconds: 60 })
    assert.equal(seen[0].url, '/api/v1/inquiries/whatsapp/start')
    assert.equal(seen[0].init.body, '{"phone":"+919000000000"}')
    assert.equal(seen[0].init.headers['X-Inquiry-Request'], '1')
    assert.equal(seen[0].init.headers['X-Captcha-Token'], 'tok-1')
    assert.ok(!('X-CSRF-Token' in seen[0].init.headers) && !('X-SKS-Auth' in seen[0].init.headers), 'a visitor has no checkout session')
    reply = { status: 200, body: { data: { verified: true } } }
    await checkEnquiryCode('v-1', '+919000000000', '123456')
    assert.equal(seen[1].url, '/api/v1/inquiries/whatsapp/check')
    assert.deepEqual(JSON.parse(seen[1].init.body), { verificationId: 'v-1', phone: '+919000000000', code: '123456' })
    assert.ok(!('X-Captcha-Token' in seen[1].init.headers), 'no security token on the check')
    assert.equal(seen[1].init.headers['X-Inquiry-Request'], '1')
    reply = { status: 422, body: { error: { code: 'WRONG_CODE', message: 'raw', details: { triesLeft: 2 } } } }
    await assert.rejects(checkEnquiryCode('v-1', '+919000000000', '000000'), { message: 'Wrong code. 2 tries left.' })
    reply = { status: 422, body: { error: { code: 'WHATSAPP_INDIA_ONLY', message: 'raw' } } }
    await assert.rejects(startEnquiryCode('+6591234567', 'tok-2'), { message: 'WhatsApp updates work only for Indian (+91) numbers.' })
  } finally { globalThis.fetch = realFetch }
})

test('the enquiry carries the verification id, and a refused one says to verify', async () => {
  globalThis.window = { location: { hostname: 'shop.test' } }
  const client = await vite.ssrLoadModule('/src/data/inquiryClient.ts').finally(() => { delete globalThis.window })
  const realFetch = globalThis.fetch
  let sent, reply = { status: 201, body: { data: { reference: 'SKS-20', whatsappQueued: true } } }
  globalThis.fetch = async (url, init) => { sent = JSON.parse(init.body); return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } }) }
  try {
    await client.sendInquiry({ type: 'contact', name: 'Asha', phone: '+919876543210', message: 'Hi', whatsappOptIn: true, whatsappVerification: 'v-1' }, 'k1', 't')
    assert.equal(sent.whatsappVerification, 'v-1')
    reply = { status: 409, body: { error: { code: 'WHATSAPP_NOT_VERIFIED', message: 'raw words' } } }
    await assert.rejects(client.sendInquiry({ name: 'A', email: 'a@b.co', subject: 'S', message: 'm', whatsappOptIn: true }, 'k2'), { message: 'Verify your WhatsApp number, or untick the box.' })
  } finally { globalThis.fetch = realFetch }
})

test('the code box can use another API and wait for the security check; a help form hides the tick until the server offers WhatsApp', async () => {
  const { WhatsAppVerify } = await vite.ssrLoadModule('/src/components/WhatsAppVerify.tsx')
  const view = props => renderToString(createElement(WhatsAppVerify, { phone: '9000000000', verified: false, onVerified() {}, ...props }))
  const send = html => html.match(/<button[^>]*>Send code on WhatsApp<\/button>/)?.[0] ?? ''
  const api = { start: async () => ({ resendInSeconds: 60 }), check: async () => ({}) }
  assert.ok(send(view({ api })) && !/disabled/.test(send(view({ api }))), 'no csrf token needed with its own API')
  const waiting = view({ api, canStart: false, waitText: 'Tick the security check below, then send the code.' })
  assert.match(send(waiting), /disabled/)
  assert.ok(waiting.replace(/<[^>]+>/g, '').includes('Tick the security check below, then send the code.'))
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  const captcha = read('components/InquiryCaptcha.tsx'), page = read('pages/InfoPage.tsx')
  assert.match(captcha, /data\?\.whatsapp === true/, 'the server says whether WhatsApp is on')
  assert.equal(page.match(/captcha\.whatsapp && <WhatsAppTick/g).length, 2, 'both forms wait for the server')
  assert.equal(page.match(/startEnquiryCode\(full, captcha\.token\)/g).length + page.match(/useEnquiryCode\(/g).length >= 3, true, 'the start uses the form\'s security token')
  assert.match(page, /finally \{ captcha\.reset\(\) \}/, 'a token works once: the widget is redrawn after every start')
  assert.equal(page.match(/whatsappVerification/g).length >= 2, true, 'both forms send the id')
  assert.equal(page.match(/code\.verified/g).length >= 2, true, 'both forms stop an unverified tick before sending')
  assert.match(page, /if \(!wa\)/, 'unticking clears the verified number')
})

test('a refused WhatsApp proof asks for a new code and keeps the rest of the form', async () => {
  globalThis.window = { location: { hostname: 'shop.test' } }
  const client = await vite.ssrLoadModule('/src/data/inquiryClient.ts').finally(() => { delete globalThis.window })
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { code: 'WHATSAPP_NOT_VERIFIED', message: 'raw' } }), { status: 409, headers: { 'content-type': 'application/json' } })
  try {
    await assert.rejects(client.sendInquiry({ name: 'A', email: 'a@b.co', subject: 'S', message: 'm', whatsappOptIn: true, whatsappVerification: 'old' }, 'k'),
      { message: 'Verify your WhatsApp number, or untick the box.', code: 'WHATSAPP_NOT_VERIFIED' }, 'the code stays on the error')
  } finally { globalThis.fetch = realFetch }
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  const page = read('pages/InfoPage.tsx')
  assert.equal(page.match(/code === 'WHATSAPP_NOT_VERIFIED'\) code\.clear\(\)/g).length, 2, 'both forms clear the verified number')
  assert.equal(page.match(/form\.reset\(\)/g).length, 2, 'only a sent form is cleared: a refusal leaves the typed text')
  assert.match(read('components/WhatsAppVerify.tsx'), /if \(!verified\) \{ setSent\(false\)/, 'the Send code button comes back when the proof is dropped')
})

test('every class the shared help-form parts use has its rules in a file the part itself loads', () => {
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  // The code box carries its own rules; the checkout's stylesheet (a lazy chunk a help page never loads) keeps none of them.
  assert.match(read('components/WhatsAppVerify.tsx'), /import '\.\/WhatsAppVerify\.css'/)
  const own = read('components/WhatsAppVerify.css')
  for (const rule of ['\\.ks-wa-verify \\{', '\\.ks-wa-verify \\.button \\{', '\\.ks-wa-verify-actions \\{', '\\.ks-wa-verify input \\{', '\\.ks-wa-verified \\{']) assert.match(own, new RegExp(rule), rule)
  assert.doesNotMatch(read('pages/CustomerCommerce.css'), /\.ks-wa-/, 'no .ks-wa- rule left in the checkout stylesheet')
  // The 21 px indent is the box's own hint only; the code box's hint and status line start at their field's edge.
  assert.match(read('components/WhatsAppOptIn.css'), /\.cc-whatsapp > \.ks-field-hint \{/)
  assert.doesNotMatch(read('components/WhatsAppOptIn.css'), /\.cc-whatsapp \.ks-field-hint/)
  // Each shared part imports the stylesheet of the classes it renders.
  for (const [part, css] of [['components/Field.tsx', '../styles/forms.css'], ['components/CountryPicker.tsx', './CountryPicker.css'], ['components/WhatsAppOptIn.tsx', './WhatsAppOptIn.css']])
    assert.ok(read(part).includes(`import '${css}'`), part + ' loads ' + css)
})

test('every class the admin stock row and courier box use has a rule in a stylesheet, and the picked option never fills with currentColor', () => {
  const root = new URL('../src/', import.meta.url)
  const sheets = new Map()
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const next = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir)
      if (entry.isDirectory()) walk(next)
      else if (entry.name.endsWith('.css')) sheets.set(entry.name, readFileSync(next, 'utf8'))
    }
  }
  walk(root)
  const all = [...sheets.values()].join('\n')
  for (const part of ['components/ProductStock.tsx', 'components/AdminProductRow.tsx', 'pages/AdminCourierCharge.tsx']) {
    const classes = [...new Set(readFileSync(new URL(part, root), 'utf8').match(/\b(?:ks|cc)-[a-z0-9]+(?:-[a-z0-9]+)*/g))]
    const missing = classes.filter(name => !new RegExp('\\.' + name + '(?![\\w-])').test(all))
    assert.deepEqual(missing, [], part + ' uses classes with no CSS rule')
  }
  for (const name of ['AdminPage.css', 'ProductStock.css', 'AdminProductRow.css', 'AdminCourierCharge.css'])
    assert.ok(sheets.has(name) && !/background(-color)?:\s*currentColor/i.test(sheets.get(name)), name + ' exists and sets no currentColor background')
  // Each part loads its own sheet: the admin pages are lazy chunks.
  for (const [part, css] of [['components/ProductStock.tsx', './ProductStock.css'], ['components/AdminProductRow.tsx', './AdminProductRow.css'], ['pages/AdminCourierCharge.tsx', './AdminCourierCharge.css']])
    assert.ok(readFileSync(new URL(part, root), 'utf8').includes("import '" + css + "'"), part + ' imports ' + css)
})

// ---- Admin redesign: colours live in tokens, and the token pairs are readable ----
const adminSheets = ['components/ui/glassy-dashboard.css', 'pages/AdminPage.css', 'pages/AdminHome.css', 'pages/AdminReporting.css', 'pages/AdminRevenueChart.css',
  'components/ProductStock.css', 'components/AdminProductRow.css', 'pages/AdminCourierCharge.css']
const sheetText = name => readFileSync(new URL('../src/' + name, import.meta.url), 'utf8')

test('no hex colour in the admin CSS outside the token block, and every admin part loads its own sheet', () => {
  for (const name of adminSheets) {
    let css = sheetText(name)
    if (name.endsWith('glassy-dashboard.css')) css = css.replace(/\/\* tokens:start \*\/[\s\S]*?\/\* tokens:end \*\//, '')
    css = css.replace(/\/\*[\s\S]*?\*\//g, '')
    assert.deepEqual(css.match(/#[0-9a-f]{3,8}\b/gi) ?? [], [], name + ' writes a hex colour outside the tokens')
  }
  for (const [part, css] of [['pages/AdminHome.tsx', './AdminHome.css'], ['pages/AdminReporting.tsx', './AdminReporting.css'], ['pages/AdminRevenueChart.tsx', './AdminRevenueChart.css']])
    assert.ok(sheetText(part).includes(`import '${css}'`), part + ' imports ' + css)
})

test('every text and fill pair of the admin tokens reads at 4.5:1 or better', () => {
  const block = sheetText('components/ui/glassy-dashboard.css').match(/\/\* tokens:start \*\/([\s\S]*?)\/\* tokens:end \*\//)[1]
  const token = Object.fromEntries([...block.matchAll(/--gd-([a-z0-9-]+):\s*(#[0-9a-f]{6})/gi)].map(match => [match[1], match[2]]))
  const light = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
  const ratio = (a, b) => { const [hi, lo] = [light(token[a]), light(token[b])].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05) }
  const pairs = [['ink', 'card'], ['ink', 'soft'], ['ink', 'grey'], ['ink', 'stone'], ['ink', 'track'], ['ink', 'page-top'], ['ink', 'page-bottom'], ['muted', 'card'], ['muted', 'soft'], ['muted', 'grey'], ['muted', 'track'], ['muted', 'page-bottom'],
    ['muted-on-stone', 'stone'], ['on-black', 'black'], ['muted-on-black', 'black'], ['on-black', 'button'], ['up', 'up-bg'], ['down', 'down-bg'], ['up-on-black', 'up-bg-on-black'], ['amber-ink', 'amber-bg'], ['down', 'card'], ['down', 'soft']]
  for (const [text, ground] of pairs) assert.ok(ratio(text, ground) >= 4.5, `${text} on ${ground} is ${ratio(text, ground).toFixed(2)}:1`)
  // Pictures need 3:1: the hatched bars and the stock dots against a white card.
  for (const fill of ['chart-3', 'amber', 'up', 'down']) assert.ok(ratio(fill, 'card') >= 3, fill + ' on card is ' + ratio(fill, 'card').toFixed(2) + ':1')
})

test('an offer without a discount does not advertise 0% off', async () => {
  const { SpecialOffersPage } = await vite.ssrLoadModule('/src/pages/SpecialOffersPage.tsx')
  const offer = (id, discountPercent) => ({ id, kind: 'discount', title: `Box ${id}`, description: '', details: '', imageUrl: null, videoUrl: null,
    basePricePaise: 75000, discountPercent, discountPaise: 750 * discountPercent, offerPricePaise: 75000 - 750 * discountPercent })
  const html = renderToString(createElement(MemoryRouter, null, createElement(SpecialOffersPage, {
    addToCart: () => {}, offerFeed: { items: [offer(1, 0), offer(2, 10)], status: 'ready', error: '' },
  }))).replaceAll('<!-- -->', '')
  assert.deepEqual([...html.matchAll(/class="special-offer-kicker">([^<]*)</g)].map(match => match[1]), ['SPECIAL OFFER', 'SPECIAL OFFER · 10% OFF'])
  assert.doesNotMatch(html, /\b0% off/i)
})

const pak = { id: 1, name: 'Mysore Pak', category: 'Ghee sweets', image: '/a.webp', prices: { '250g': 180, '500g': 350, '1kg': 640 }, stockLeftGrams: 1000 }
const sweet = (id, name, extra = {}) => ({ id, name, category: 'Ghee sweets', image: '/a.webp', prices: { '250g': 100, '500g': 200, '1kg': 400 }, ...extra })
const line = (product, weight, quantity = 1) => ({ product, weight, quantity })

test('the bag counts one sweet in grams across its weights and stops at what is left', async () => {
  const stock = await vite.ssrLoadModule('/src/data/bagStock.ts')
  const cart = [line(pak, '250g', 2), line(pak, '500g')]
  assert.equal(stock.bagGrams(cart, 1), 1000)
  assert.equal(stock.overStock(cart, pak, '250g'), true, 'one more pack would be more than is left')
  assert.equal(stock.overStock([line(pak, '500g')], pak, '500g'), false, 'exactly what is left is allowed')
  assert.equal(stock.overStock(cart, { id: 1, stockLeftGrams: null }, '1kg'), false, 'an unlimited sweet never stops')
  assert.equal(stock.stockFullText(cart, pak), '1 kg of Mysore Pak is left, and it is already in your bag.')
  assert.equal(stock.stockFullText([line(pak, '500g')], pak), '1 kg of Mysore Pak is left. You have 500 g in your bag.')
  // Under the line in the bag the name is already there.
  assert.equal(stock.stockLineText(cart, pak), '1 kg left, all of it is in your bag.')
  assert.equal(stock.stockLineText([line(pak, '500g')], pak), '1 kg left. You have 500 g in your bag.')
})

test('the missing sweets are read from the 409, and an old server keeps today\'s sentence', async () => {
  const missing = await vite.ssrLoadModule('/src/components/MissingSweets.tsx')
  const items = [{ sku: 'KS-1-1kg', leftGrams: 0 }]
  const error = extra => Object.assign(new Error('x'), { code: 'STOCK_UNAVAILABLE', ...extra })
  assert.deepEqual(missing.stockProblem(error({ items })), { items, heldByOrder: undefined })
  assert.equal(missing.stockProblem(error({ items, heldByOrder: 'abc-1' })).heldByOrder, 'abc-1')
  assert.equal(missing.stockProblem(error()), null)
  assert.equal(missing.stockProblem(error({ items: [{ sku: 1 }] })), null)
  assert.equal(missing.stockProblem(Object.assign(new Error('x'), { code: 'OTHER', items })), null)
  assert.deepEqual(missing.unavailableLines([line(pak, '250g', 5), line(sweet(2, 'Laddu', { inStock: false }), '500g'), line(sweet(3, 'Jangiri'), '1kg')]),
    [{ sku: 'KS-1-250g', leftGrams: 1000 }, { sku: 'KS-2-500g', leftGrams: 0 }])
})

test('the block names each missing sweet, offers more like it, and only what can be bought', async () => {
  const missing = await vite.ssrLoadModule('/src/components/MissingSweets.tsx')
  const laddu = sweet(2, 'Laddu', { category: 'Festival', bestSeller: true })
  const products = [pak, sweet(3, 'Gone', { inStock: false }), sweet(4, 'Badusha'), laddu, sweet(5, 'In bag'), sweet(6, 'Other', { category: 'Festival' })]
  const cart = [line(pak, '250g', 8), line(sweet(5, 'In bag'), '250g')]
  const render = (problem, shop = {}) => renderToString(createElement(MemoryRouter, null, createElement(missing.Shop.Provider,
    { value: { cart, products, addToCart() {}, updateQuantity() {}, ...shop } }, createElement(missing.MissingSweets, { problem }))))
  assert.match(render(null, { cart: [] }), />Explore more sweets</, 'the empty bag shows best sellers')
  const html = render({ items: [{ sku: 'KS-1-250g', leftGrams: 500 }], heldByOrder: '0b0e7c2e-1111-2222-3333-444455556666' })
  const text = html.replace(/<!-- -->/g, '')
  assert.match(text, />500 g of Mysore Pak is left\. You have 2 kg in your bag\.</)
  assert.match(text, /aria-label="Remove from bag: Mysore Pak"/)
  assert.match(text, /href="\/cart"[^>]*>Change your bag</)
  assert.match(text, /still holds this sweet/)
  assert.match(text, /href="\/payment\/status\?order=0b0e7c2e-1111-2222-3333-444455556666"[^>]*>Open that order</)
  assert.match(text, />Explore more sweets like this</)
  assert.deepEqual([...text.matchAll(/aria-label="Add to bag: ([^,]+),/g)].map(found => found[1]), ['Badusha', 'Laddu'], 'same category first, then best sellers')
  assert.match(render({ items: [{ sku: 'KS-1-250g', leftGrams: 0 }] }), /Mysore Pak \(250 g\) is sold out right now\./)
  assert.doesNotMatch(render({ items: [{ sku: 'KS-1-250g', leftGrams: 0 }] }), /holds this sweet/)
  assert.doesNotMatch(render({ items: [{ sku: 'KS-1-250g', leftGrams: 0 }] }, { products: [pak] }), /Explore more/, 'nothing to recommend')
  // The list's stock can lag behind the shop's refusal: an emptied bag must not offer that sweet straight back.
  const emptied = render(null, { cart: [] })
  assert.match(emptied, /aria-label="Add to bag: Badusha,/)
  assert.doesNotMatch(emptied, /aria-label="Add to bag: Mysore Pak,/)
})

test('a full bag line says so and its plus button does nothing more', () => {
  const html = renderToString(createElement(MemoryRouter, null, createElement(shopping.CartDrawer, {
    standalone: true, cart: [line(pak, '500g', 2)], cartCount: 2, cartTotal: 700, onClose: () => {}, onUpdateQuantity: () => {}, onBrowse: () => {},
  })))
  assert.match(html, /<span class="ks-stock-left">1 kg left, all of it is in your bag\.<\/span>/)
  assert.match(html, /<button[^>]*aria-label="Add one Mysore Pak"[^>]*aria-disabled="true"/)
  // With room for one more, the bag's line says what is left, without "Only".
  const room = renderToString(createElement(MemoryRouter, null, createElement(shopping.CartDrawer, {
    standalone: true, cart: [line(pak, '250g', 1)], cartCount: 1, cartTotal: 175, onClose: () => {}, onUpdateQuantity: () => {}, onBrowse: () => {},
  })))
  assert.match(room, /<span class="ks-stock-left">1 kg left<\/span>/)
})

test('a sent message or concern leaves the customer a copy, gone when the form changes (E-Commerce Rules)', async () => {
  globalThis.window = { location: { hash: '' }, addEventListener() {}, removeEventListener() {} }
  const { SentCopy, sentCopyText } = await vite.ssrLoadModule('/src/pages/InfoPage.tsx').finally(() => { delete globalThis.window })
  const text = sentCopyText('SKS-12', 'Order reference: AB12\r\nThe box was open.', new Date('2026-12-29T10:12:00.000Z'))
  assert.match(text, /^Sent on 29 December 2026[^\n]*3:42[^\n]*IST\nReference: SKS-12\n\nOrder reference: AB12\r\nThe box was open\.$/)
  const html = renderToString(createElement(SentCopy, { text }))
  assert.match(html, /<textarea[^>]*readOnly[^>]*>[^<]*The box was open\./i)
  assert.match(html, /<button type="button"[^>]*>[\s\S]*Copy<\/button>/)
  const page = readFileSync(new URL('../src/pages/InfoPage.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  // Both forms: set only after the server's answer, cleared before each send and on any change. Nothing is stored.
  assert.equal(page.match(/const sent = await sendInquiry\([\s\S]{0,400}?setSentCopy\(sentCopyText\(sent\.reference, /g)?.length, 2)
  assert.equal(page.match(/setSentCopy\(''\)/g)?.length, 4)
  assert.equal(page.match(/\{sentCopy && <SentCopy text=\{sentCopy\} \/>\}/g)?.length, 2)
  assert.doesNotMatch(page, /localStorage|sessionStorage/)
  const source = file => readFileSync(new URL('../src/' + file, import.meta.url), 'utf8')
  assert.match(source('pages/AdminPage.tsx'), /hint="Use your lowest price of the last 30 days\. Customers see it crossed out\."/)
  assert.match(source('components/ProductStock.tsx'), /Customers see this\. Choose it only when it is true\./)
})

test('the payment window: a failed or closed payment asks the server to check, one request at a time, then opens the order page', async t => {
  const realFetch = globalThis.fetch, realWindow = globalThis.window
  const posted = [], checks = [], waiting = []
  let options, failed
  // The checkout modules read the address as they load.
  globalThis.window = { location: { hostname: 'shop.test' }, dispatchEvent() {}, Razorpay: class {
    constructor(given) { options = given }
    on(event, handler) { if (event === 'payment.failed') failed = handler }
    open() {}
  } }
  const ok = data => new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.fetch = async (url, init) => {
    posted.push(url.replace('/api/v1/payments/', ''))
    if (url.endsWith('/attempts')) return ok({ orderId: 'o1', providerOrderId: 'order_x', keyId: 'k', currency: 'INR', amountPaise: 100, status: 'PENDING' })
    if (!url.endsWith('/check')) return ok({})
    checks.push(init)
    return new Promise((resolve, reject) => waiting.push({ answer: () => resolve(ok({ status: 'failed' })), drop: () => reject(new TypeError('offline')) }))
  }
  const settle = async () => { for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve)) }
  let opened = 0
  try {
    const { openPayment } = await vite.ssrLoadModule('/src/pages/openPayment.ts')
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await openPayment({ orderId: 'o1', totalPaise: 100, csrfToken: 'token', prefill: { contact: '9' }, done: () => { opened++ } })
    // Failed twice, then closed, before the server answered: one request, and nothing opens yet.
    failed(); failed(); options.modal.ondismiss()
    await settle()
    assert.deepEqual([checks.length, opened], [1, 0])
    assert.equal(checks[0].method, 'POST')
    assert.equal(checks[0].body, JSON.stringify({ orderId: 'o1' }))
    assert.deepEqual(checks[0].headers, { 'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': 'token' })
    waiting[0].answer()
    await settle()
    assert.ok(opened > 0, 'the order page opens on the answer')
    // A later failure asks again. No answer: the order page opens after 3 seconds, not before.
    opened = 0
    failed()
    t.mock.timers.tick(2999)
    await settle()
    assert.deepEqual([checks.length, opened], [2, 0])
    t.mock.timers.tick(1)
    await settle()
    assert.equal(opened, 1)
    // "Retry" inside the window: the normal handler verifies and opens the order page, without a check of its own.
    opened = 0
    await options.handler({ razorpay_payment_id: 'pay_x', razorpay_order_id: 'order_x', razorpay_signature: 's' })
    assert.deepEqual([posted.at(-1), checks.length, opened], ['verify', 2, 1])
    // A check that cannot be sent changes nothing for the customer.
    waiting[1].answer()
    await settle()
    opened = 0
    options.modal.ondismiss()
    waiting[2].drop()
    await settle()
    assert.deepEqual([checks.length, opened], [3, 1])
  } finally {
    globalThis.fetch = realFetch
    globalThis.window = realWindow
  }
})
