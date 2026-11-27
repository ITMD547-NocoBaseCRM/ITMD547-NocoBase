// BeautyWithin service catalog (authoritative source supplied by the business, 2026-11-20). All prices USD.
//
// One entry per distinct service. `key` is the stable source identifier used for idempotent imports (it never
// changes, even when the name is edited in the CRM). Services listed in several catalog sections (Men's Services,
// Promotions) are ONE entry with `alsoListedIn`; the section where it first appears is its primary category.
//
// price: string with two decimals, or null when the catalog gives no standalone price ("Not specified",
//        membership-based, packages). null is never treated as $0.
// packagePrice / packageSessions: packages only. The package total is NOT the per-session price: booked package
//        sessions get no price from the catalog (payments record what was actually paid).
// description: verbatim from the source, or null when the source has none (descriptions are never invented).
// availableDays: ['sun'] = may only be booked on Sundays. Promotions have no dates (none were supplied).

const CATEGORIES = [
  { key: 'body-waxing', name: 'Body Waxing' },
  { key: 'facial-treatments', name: 'Facial Treatments' },
  { key: 'eyebrows-face', name: 'Eyebrows & Face' },
  { key: 'eyelashes', name: 'Eyelashes' },
  { key: 'massage-body-care', name: 'Massage & Body Care' },
  { key: 'makeup', name: 'Makeup' },
  { key: 'mens-services', name: "Men's Services" },
  { key: 'membership-services', name: 'Membership Services' },
  { key: 'packages', name: 'Packages' },
  { key: 'promotions', name: 'Promotions' },
];

const SKIN_TAG = 'Say goodbye to bothersome skin tags with a simple and gentle solution';
const s = (key, name, category, durationMinutes, price, extra = {}) => ({
  key,
  name,
  category,
  durationMinutes,
  price,
  description: null,
  serviceType: 'service',
  alsoListedIn: [],
  availableDays: null,
  packagePrice: null,
  packageSessions: null,
  membershipBased: false,
  ...extra,
});

const SERVICES = [
  // ---- Body Waxing
  s('wax-under-arm', 'Under Arm', 'body-waxing', 15, '25.00'),
  s('wax-brazilian-hydro-jelly', 'Brazilian & Hydro-Jelly Add-On', 'body-waxing', 45, '90.00', { description: 'Add hydration to your Brazilian wax while reducing irritation' }),
  s('wax-brazilian-take-it-all-off', 'Brazilian take it all off', 'body-waxing', 30, '75.00', { description: 'Take it all off' }),
  s('wax-bikini-plus', 'Bikini Plus', 'body-waxing', 25, '50.00'),
  s('wax-bikini', 'Bikini wax', 'body-waxing', 20, '40.00'),
  s('wax-ingrown-hair-removal', 'Ingrown hair removal', 'body-waxing', 30, '40.00'),
  s('vajacial-treatment', 'Vajacial Treatment', 'body-waxing', 30, '60.00'),
  s('wax-full-leg', 'Full Leg Wax', 'body-waxing', 45, '120.00', { description: 'Soft wax for unwanted leg hair' }),
  s('wax-half-leg', 'Half Leg Wax', 'body-waxing', 30, '60.00'),
  s('wax-full-arms', 'Full Arms', 'body-waxing', 40, '50.00'),
  s('wax-partial-arm', 'Partial Arm Wax', 'body-waxing', 25, '35.00'),
  s('wax-chest-abs', 'Chest and Abs Wax', 'body-waxing', 45, '75.00'),
  s('wax-abdomen', 'Abdomen Wax', 'body-waxing', 20, '25.00'),
  s('wax-full-back', 'Full back wax', 'body-waxing', 30, '60.00'),
  s('wax-full-body', 'Full body wax', 'body-waxing', 180, '280.00'),
  s('wax-lower-back', 'Lower Back Wax', 'body-waxing', 30, '30.00'),
  s('wax-buttocks', 'Buttocks Wax', 'body-waxing', 20, '20.00'),
  s('wax-anal', 'Anal Waxing', 'body-waxing', 15, '25.00'),

  // ---- Facial Treatments
  s('facial-flash-glow', 'Flash Glow Facial', 'facial-treatments', 30, '60.00', { description: 'Radiance, refined skin in 30 minutes' }),
  s('facial-signature', 'The Beauty Within Signature Facial', 'facial-treatments', 60, '139.00', { description: 'Reveal the beauty that begins within' }),
  s('facial-back-glow-ritual', 'Back Glow Ritual', 'facial-treatments', 60, '139.00', { description: 'Targeted care for a flawless back' }),
  s('facial-luminous-oxygen', 'Luminous Oxygen Facial', 'facial-treatments', 75, '159.00', { description: 'Glow on air' }),
  s('facial-deep-clean-pore-renewal', 'Deep Clean Pore Renewal', 'facial-treatments', 60, '160.00', { description: 'Clear pores, smooth skin, confident glow' }),
  s('facial-microchanneling-collagen', 'Micro-channeling Collagen Infusion', 'facial-treatments', 60, '199.00', { description: 'Micro-channels, mega results.' }),
  s('facial-pigment-perfect-peel', 'Pigment Perfect Peel', 'facial-treatments', 60, '150.00'),
  s('facial-glowblade', 'GlowBlade Facial', 'facial-treatments', 80, '169.00', { description: 'Remove peach fuzz for flawlessly smooth, luminous skin' }),
  s('facial-hydralift', 'HydraLift Treatment', 'facial-treatments', 60, '189.00', { description: 'Hydrate, nourish, and renew from within' }),
  s('skin-tag-1-5', 'Skin Tag 1-5', 'facial-treatments', 30, '100.00', { description: SKIN_TAG }),
  s('skin-tag-6-10', 'Skin Tag 6-10', 'facial-treatments', 30, '200.00', { description: SKIN_TAG }),
  s('facial-signature-sundays', 'Signature Facial Sundays- SUNDAYS ONLY', 'facial-treatments', 60, '99.00', { serviceType: 'promotion', alsoListedIn: ['promotions'], availableDays: ['sun'] }),
  s('skin-tag-only-1', 'Skin Tag Only 1', 'facial-treatments', 30, '40.00', { description: SKIN_TAG }),
  s('facial-deep-pore-cleansing', 'Deep pore cleansing facial', 'facial-treatments', 60, '160.00'),
  s('facial-back-treatment', 'Back Facial Treatment', 'facial-treatments', 60, '139.00', { alsoListedIn: ['mens-services'] }),

  // ---- Eyebrows & Face
  s('brow-shaping-wax', 'Eyebrow Shaping Wax', 'eyebrows-face', 20, '27.00', { description: 'Brow mapping + shaping with wax' }),
  s('brow-tint', 'Eyebrow Tint', 'eyebrows-face', 30, '25.00'),
  s('brow-tint-wax', 'Eyebrow tinting & wax', 'eyebrows-face', 45, '50.00'),
  s('brow-lamination-wax-tint', 'Brow Lamination, Wax and Tint', 'eyebrows-face', 90, '110.00'),
  s('brow-lamination', 'Brow Lamination', 'eyebrows-face', 60, '80.00'),
  s('brow-lamination-wax', 'Brow Lamination + wax', 'eyebrows-face', 60, '100.00'),
  s('brow-lamination-lash-lift-tint', 'Brow Lamination + Lash Lift and tint', 'eyebrows-face', 90, '180.00'),
  s('wax-full-face', 'Full face wax', 'eyebrows-face', 30, '55.00'),
  s('wax-upper-lip', 'Upper Lip wax', 'eyebrows-face', 10, '10.00'),
  s('wax-nose', 'Nose wax', 'eyebrows-face', 10, '15.00', { alsoListedIn: ['mens-services'] }),
  s('wax-chin', 'Chin wax', 'eyebrows-face', 10, '15.00'),
  s('wax-ears', 'Ears Wax', 'eyebrows-face', 30, '15.00', { alsoListedIn: ['mens-services'] }),
  s('wax-sideburn', 'Sideburn', 'eyebrows-face', 20, '20.00'),
  s('wax-nape-neck', 'Nape hair Neck cleanup wax', 'eyebrows-face', 10, '20.00'),
  s('brow-mens-wax', "Men's Eyebrow Wax", 'eyebrows-face', 20, '25.00', { alsoListedIn: ['mens-services'] }),

  // ---- Eyelashes
  s('lash-lift-tint', 'Lash lift and Tint', 'eyelashes', 60, '115.00'),
  s('lash-korean-lift', 'Korean Lash Lift', 'eyelashes', 75, '115.00', { description: 'Naturally Lifted. Korean Inspired.' }),
  s('lash-ext-classic', 'Individual Lash extensions-Classic', 'eyelashes', 120, '139.00'),
  s('lash-ext-hybrid-full', 'Individual lashes- Hybrid fullset', 'eyelashes', 135, '155.00'),
  s('lash-ext-volume', 'Individual lash ext -Volume set', 'eyelashes', 150, '175.00'),
  s('lash-fill-classic-2wk', 'Classic 2 week Fill in', 'eyelashes', 75, '85.00'),
  s('lash-fill-3wk', '3 week Fill in', 'eyelashes', 90, '105.00'),
  s('lash-fill-hybrid-1wk', 'Hybrid 1 Week fill-in', 'eyelashes', 45, '75.00'),
  s('lash-fill-hybrid-2wk', 'Hybrid 2 week fill in', 'eyelashes', 75, '95.00'),
  s('lash-fill-hybrid-3wk', 'Hybrid 3 week fill in', 'eyelashes', 90, '115.00'),
  s('lash-removal', 'Lash Removal', 'eyelashes', 30, '40.00'),
  s('lash-eyelash-tint', 'Eyelash Tint', 'eyelashes', 20, '25.00'),
  s('lash-fill-1wk', '1 week Fill in', 'eyelashes', 40, '65.00'),
  s('lash-tint', 'Lash Tint', 'eyelashes', 30, '25.00'),

  // ---- Massage & Body Care
  s('body-intimate-brightening', 'Intimate Brightening', 'massage-body-care', 60, '125.00', { description: 'Brighten up any area of your body to even the skin tone' }),
  s('body-full-scrub', 'Full Body Scrub', 'massage-body-care', 75, '120.00'),
  s('massage-swedish', 'Swedish Massage', 'massage-body-care', 60, '120.00', { alsoListedIn: ['mens-services'] }),
  s('massage-hot-stone', 'Hot Stone Massage', 'massage-body-care', 60, '160.00'),
  s('massage-lymphatic', 'Lymphatic Massage', 'massage-body-care', 60, '160.00'),
  s('body-rf-skin-tightening', 'Radio Frequency Skin Tightening', 'massage-body-care', 60, '100.00'),
  s('massage-30', 'Massage 30 MIN', 'massage-body-care', 30, '60.00'),
  s('massage-sculpting', 'Sculping massage', 'massage-body-care', 60, null, { serviceType: 'package', packagePrice: '500.00', packageSessions: 5, description: '5 sessions included. Valid for 12 months.', alsoListedIn: ['packages'] }), // $500 package (booking site)
  s('body-sculpting-cavitation', 'Body Sculpting Cavitation', 'massage-body-care', 60, '125.00'),
  s('massage-duo', 'Massage Duo', 'massage-body-care', 60, '240.00'),
  s('massage-deep-tissue', 'Deep Tissue Massage', 'massage-body-care', 60, '140.00'),
  s('massage-lymphatic-post-surgery', 'Lymphatic Post surgery', 'massage-body-care', 90, '120.00'),

  // ---- Makeup
  s('makeup-trial', 'Make-up Trial', 'makeup', 60, '70.00'),
  s('makeup-evening', 'Evening Makeover', 'makeup', 60, '90.00'),
  s('makeup-bridal-glam', 'Bridal Glam', 'makeup', 120, '180.00', { description: 'Bring your vision to life with our makeup application' }),

  // ---- Men's Services (only the ones not listed elsewhere; the rest are alsoListedIn above)
  s('wax-full-back-shoulders', 'Full back wax & Shoulders', 'mens-services', 30, '90.00'),
  s('wax-manzilian', 'Manzilian wax', 'mens-services', 45, '80.00', { description: 'The Manzilian wax includes includes the bikini line, a butt strip between the cheeks.' }),

  // ---- Membership Services (price comes from the membership; no standalone price)
  // Linked to an existing membership through membershipBenefits (owner: "any membership"; the import picks the first
  // active membership and reports which one).
  s('membership-brazilian-take-it-all-off', 'Membership Brazilian take it all off', 'membership-services', 30, null, { serviceType: 'membership', membershipBased: true }),

  // ---- Packages (package total stored separately; session duration = source booking duration)
  s('package-brightening-4', 'Brightening package of 4', 'packages', 60, null, { serviceType: 'package', packagePrice: '400.00', packageSessions: 4 }),
  s('package-body-sculpting-cavitation', 'Package of Body Sculpting Cavitation', 'packages', 60, null, { serviceType: 'package', packagePrice: '400.00', packageSessions: 4 }), // 4 × 1 hr (confirmed by the owner)
  s('package-bf-3-lash-lifts', 'Black Friday 3 Lash Lifts 🖤', 'packages', 60, null, { serviceType: 'package', packagePrice: '299.00', packageSessions: 3, alsoListedIn: ['promotions'] }),
  s('package-bf-6-brazilian', 'Black Friday 6 Brazilian Waxs 🖤', 'packages', 30, null, { serviceType: 'package', packagePrice: '360.00', packageSessions: 6, alsoListedIn: ['promotions'] }),

  // ---- Promotions (no dates were supplied: none are assumed)
  s('promo-thanksgiving-lymphatic', 'Thanksgiving Self-Care Lymphatic Massage', 'promotions', 60, '100.00', { serviceType: 'promotion' }),
  s('promo-thanksgiving-hydra-facial', 'Thanksgiving Self-Care Hydra Facial', 'promotions', 60, '139.00', { serviceType: 'promotion' }),
];

/**
 * Catalog listings that repeat an existing entry (handled with alsoListedIn, one record each), and similar names
 * that are deliberately kept as separate services, for administrator review.
 */
const REPEATED_LISTINGS = [
  { listing: "Men's Services → Ears Wax", key: 'wax-ears' },
  { listing: "Men's Services → Nose wax", key: 'wax-nose' },
  { listing: "Men's Services → Men's Eyebrow Wax", key: 'brow-mens-wax' },
  { listing: "Men's Services → Back Facial Treatment", key: 'facial-back-treatment' },
  { listing: "Men's Services → Swedish Massage", key: 'massage-swedish' },
  { listing: 'Promotional Services → Signature Facial Sundays- SUNDAYS ONLY', key: 'facial-signature-sundays' },
];

const KEPT_SEPARATE = [
  { a: 'wax-full-back', b: 'wax-full-back-shoulders', why: '"Full back wax" ($60) and "Full back wax & Shoulders" ($90, Men\'s) differ in name and price. The brief lists Full back wax as a repeated listing; kept separate until confirmed.' },
  { a: 'brow-tint', b: 'brow-tint-wax', why: 'Tint only vs tint + wax (different price and duration).' },
  { a: 'lash-eyelash-tint', b: 'lash-tint', why: 'Same price ($25) but 20 vs 30 minutes; possibly one service listed twice.' },
  { a: 'facial-deep-clean-pore-renewal', b: 'facial-deep-pore-cleansing', why: 'Same price and duration ($160, 60 min); possibly an old and a new name for one facial.' },
  { a: 'facial-back-glow-ritual', b: 'facial-back-treatment', why: 'Same price and duration ($139, 60 min); possibly an old and a new name.' },
  { a: 'lash-fill-classic-2wk', b: 'lash-fill-hybrid-2wk', why: 'Classic vs Hybrid fills are different services.' },
  { a: 'lash-fill-1wk', b: 'lash-fill-hybrid-1wk', why: '"1 week Fill in" (classic?) vs "Hybrid 1 Week fill-in".' },
  { a: 'lash-fill-3wk', b: 'lash-fill-hybrid-3wk', why: '"3 week Fill in" (classic?) vs "Hybrid 3 week fill in".' },
  { a: 'massage-lymphatic', b: 'promo-thanksgiving-lymphatic', why: 'Regular service vs Thanksgiving promotion.' },
  { a: 'facial-hydralift', b: 'promo-thanksgiving-hydra-facial', why: 'Possibly the promotion of HydraLift ($189 → $139); kept separate.' },
  { a: 'facial-signature', b: 'facial-signature-sundays', why: 'Regular Signature Facial ($139) vs Sunday-only promotion ($99).' },
  { a: 'wax-brazilian-take-it-all-off', b: 'membership-brazilian-take-it-all-off', why: 'Pay-per-visit vs membership-covered Brazilian.' },
];

module.exports = { CATEGORIES, SERVICES, REPEATED_LISTINGS, KEPT_SEPARATE };
