import { normalizeAllergens, type Diet } from "./constants.js";
import { searchDiet } from "./guardrails.js";

export const CATALOGUE_CUISINES = [
  "South Indian",
  "North Indian",
  "Street Food",
  "Chinese",
  "Biryani",
  "Healthy",
  "Desserts",
  "Seafood",
] as const;

export type CatalogueCuisine = (typeof CATALOGUE_CUISINES)[number];

export interface ParsedSearchIntent {
  city: string;
  /** Safety ceiling (never weaker than user profile diet). */
  diet: Diet;
  /** Specific dish category requested (e.g. "nonveg" when a non-veg user says "non vegetarian foods"). */
  requestedVegType?: "veg" | "egg" | "nonveg";
  /** Explicit catalogue cuisine only; undefined when the user did not ask for a cuisine. */
  cuisine?: CatalogueCuisine;
  /** Specific dish keyword (e.g. "chicken", "paneer biryani"). */
  dishQuery?: string;
  /** Explicit restaurant name when the user names one. */
  requestedRestaurant?: string;
  minSpiceLevel?: number;
  maxSpiceLevel?: number;
  maxPriceRupees?: number;
  budgetExclusive?: boolean;
  maxEtaMinutes?: number;
  excludeAllergens: string[];
  preferCheaper?: boolean;
  preferFaster?: boolean;
  preferSpicy?: boolean;
  preferMild?: boolean;
  /** True when the message is clearly a food search/browse request even without leading "find/show". */
  isSearchRequest: boolean;
  /** True when the user asked for a non-vegetarian dish while their profile forbids non-veg. */
  requestedDietConflictsWithProfile: boolean;
}

const ALLERGEN_PATTERNS: [RegExp, string][] = [
  [/\bpeanuts?\b/gi, "peanut"],
  [/\bgroundnuts?\b/gi, "peanut"],
  [/\beggs?\b/gi, "egg"],
  [/\bshellfish\b/gi, "shellfish"],
  [/\bdairy\b/gi, "dairy"],
  [/\bgluten\b/gi, "gluten"],
  [/\bsoy(?:a)?\b/gi, "soy"],
  [/\btree\s*nuts?\b/gi, "tree_nut"],
];

const DISH_KEYWORDS = [
  "chicken",
  "mutton",
  "paneer",
  "prawn",
  "prawns",
  "fish",
  "crab",
  "dosa",
  "idli",
  "vada",
  "upma",
  "poha",
  "khichdi",
  "chaat",
  "bhel",
  "dabeli",
  "pav bhaji",
  "pani puri",
  "vada pav",
  "chole",
  "dal makhani",
  "gulab jamun",
  "custard",
  "noodles",
  "manchurian",
  "fried rice",
  "momos",
  "tikka",
  "korma",
  "curry",
];

/** Extract ONLY an explicitly requested canonical catalogue cuisine. Never guess from "spicy", "hot", "veg", "non-veg", or "indian". */
export function extractExplicitCuisine(message: string): CatalogueCuisine | undefined {
  if (/\bsouth\s+indian\b/i.test(message)) return "South Indian";
  if (/\bnorth\s+indian\b/i.test(message)) return "North Indian";
  if (/\bstreet\s+food\b/i.test(message)) return "Street Food";
  if (/\bchinese\b/i.test(message)) return "Chinese";
  if (/\bbiryanis?\b/i.test(message)) return "Biryani";
  if (/\bdesserts?\b/i.test(message)) return "Desserts";
  if (/\bseafood\b/i.test(message)) return "Seafood";
  if (/\bhealthy\b/i.test(message)) return "Healthy";
  return undefined;
}

/** Extract allergens appearing after exclusion phrases like "no peanuts", "without peanuts and soy", "avoid dairy, gluten". */
export function extractExcludedAllergens(message: string): string[] {
  const found: string[] = [];
  const clauses = message.matchAll(
    /\b(?:no|without|avoid|allergic to|free of)\s+([^.;!?]+?)(?=\s+\b(?:under|below|within|in|up to|at most|max|arriving|with|for|spice|spicy|mild|less)\b|[.;!?]|$)/gi,
  );
  for (const match of clauses) {
    const chunk = match[1];
    for (const [pattern, code] of ALLERGEN_PATTERNS) {
      if (new RegExp(pattern.source, "i").test(chunk)) {
        found.push(code);
      }
    }
  }
  // Fallback for compact phrases like "no peanuts" at the end or separated by commas
  const direct = message.matchAll(
    /\b(?:no|without|avoid|allergic to)\s+(peanuts?|groundnuts?|eggs?|shellfish|dairy|gluten|soy(?:a)?|tree\s*nuts?)\b/gi,
  );
  for (const match of direct) {
    const token = match[1].toLowerCase().replace(/\s+/g, " ");
    if (token.startsWith("peanut") || token.startsWith("groundnut")) found.push("peanut");
    else if (token.startsWith("egg")) found.push("egg");
    else if (token.startsWith("soy")) found.push("soy");
    else if (token.startsWith("tree")) found.push("tree_nut");
    else found.push(token);
  }
  return normalizeAllergens(found);
}

/** Distinguish explicit food-type requests (non-veg / chicken / veg) from safety profile permissions. */
export function extractRequestedFoodType(message: string): "nonveg" | "veg" | undefined {
  const asksNonVeg =
    /\bnon[\s-]?veg(?:etarian)?\b/i.test(message) ||
    /\b(chicken|mutton|prawns?|fish|crab|meat|seafood)\b/i.test(message);
  if (asksNonVeg && !/\bveg(?:etarian)?\s+biryani\b/i.test(message)) {
    return "nonveg";
  }
  if (/\b(?:veg|vegetarian)\b/i.test(message) && !/\bnon[\s-]?veg/i.test(message)) {
    return "veg";
  }
  return undefined;
}

export function extractSpicePreference(message: string): {
  minSpiceLevel?: number;
  maxSpiceLevel?: number;
  preferSpicy?: boolean;
  preferMild?: boolean;
} {
  const explicit = message.match(/\bspice\s+level\s*(?:of\s*|>=?\s*|at least\s*)?([0-5])\b/i);
  if (explicit) {
    return { minSpiceLevel: Number(explicit[1]), preferSpicy: Number(explicit[1]) >= 3 };
  }
  if (/\b(?:less|not|low|mildly?|lightly|kam)\s+(?:spicy|hot|teekha)\b|\bmild\b/i.test(message)) {
    return { maxSpiceLevel: 2, preferMild: true };
  }
  if (/\b(?:spicy|teekha|fiery|hot)\b/i.test(message) && !/\bhot\s+(?:chocolate|coffee|tea|soup|gulab)\b/i.test(message)) {
    return { minSpiceLevel: 3, preferSpicy: true };
  }
  return {};
}

export function extractPriceConstraint(message: string): {
  maxPriceRupees?: number;
  budgetExclusive?: boolean;
  preferCheaper?: boolean;
} {
  const amountText = message.replace(/(\d),(?=\d{3}\b)/g, "$1");
  const match = amountText.match(
    /\b(under|below|less than|up to|at most|max(?:imum)?(?: of)?|within)\s*(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d{1,2})?)(?!\d|\.\d|\s*(?:min(?:ute)?s?|hours?|km)\b)/i,
  );
  if (match) {
    const exclusive = /^(under|below|less than)$/i.test(match[1]);
    return { maxPriceRupees: Number(match[2]), budgetExclusive: exclusive };
  }
  if (/\b(?:affordable|cheap(?:er)?|budget[\s-]?friendly|inexpensive|low[\s-]?cost|sasta)\b/i.test(message)) {
    return { preferCheaper: true };
  }
  return {};
}

export function extractEtaConstraint(message: string): {
  maxEtaMinutes?: number;
  preferFaster?: boolean;
} {
  const match = message.match(/\b(?:within|in|under)\s+(\d+)\s*min(?:ute)?s?\b/i);
  if (match) return { maxEtaMinutes: Number(match[1]) };
  if (/\b(?:quick(?:est)?|fast(?:est)?|jaldi)\b/i.test(message)) return { preferFaster: true };
  return {};
}

export function parseSearchIntent(
  message: string,
  user: { city: string; diet: Diet; allergens: string[] },
): ParsedSearchIntent {
  const trimmed = message.trim();
  const namedMenu = trimmed.match(/^find ([\w ()-]+?) from ([\w &'-]+?)[.!]?$/i);
  const restaurantOnly = trimmed.match(
    /^(?:please\s+)?(?:order|show me (?:options|dishes)|recommend something) from ([\w &'-]+?)(?:,\s*(?:whatever|anything|something) they recommend)?[.!?]?$/i,
  );
  const requestedRestaurant = namedMenu?.[2] ?? restaurantOnly?.[1];

  const biryani = trimmed.match(/\b(chicken|paneer|mutton|veg)\s+biryanis?\b/i);
  let dishQuery: string | undefined;
  if (namedMenu) {
    dishQuery = namedMenu[1].toLowerCase().trim();
  } else if (biryani) {
    dishQuery = `${biryani[1].toLowerCase()} biryani`;
  } else {
    for (const kw of DISH_KEYWORDS) {
      const pattern = new RegExp(`\\b${kw.replace(/\s+/g, "\\s+")}\\b`, "i");
      if (pattern.test(trimmed)) {
        dishQuery = kw === "prawns" ? "prawn" : kw;
        break;
      }
    }
  }

  const cuisine = extractExplicitCuisine(trimmed);
  const requestedVegType = extractRequestedFoodType(trimmed);
  const spice = extractSpicePreference(trimmed);
  const price = extractPriceConstraint(trimmed);
  const eta = extractEtaConstraint(trimmed);
  const requestAllergens = extractExcludedAllergens(trimmed);
  const requestsJain = /\bjain\b/i.test(trimmed);
  const requestedDiet = requestsJain ? "jain" : requestedVegType === "veg" ? "veg" : undefined;

  const diet = searchDiet(user.diet, requestedDiet);
  const requestedDietConflictsWithProfile = requestedVegType === "nonveg" && user.diet !== "nonveg";

  const isCartOrOrderCommand =
    /\b(?:checkout|cart|basket|place(?: the)? order|cancel|track|preview|raise (?:this order|the|my)|keep my cart|make it (?:two|2)|swap|replace|remove|delete|option \d+|add (?:the )?(?:first|second|third|option))\b/i.test(
      trimmed,
    );
  const hasExplicitLead =
    /^\s*(?:please\s+)?(?:find|search|show(?: me)?|recommend|suggest|list|get me|i want|mujhe|looking for|give me|any)\b/i.test(
      trimmed,
    );
  const hasFoodDescriptor =
    Boolean(cuisine || dishQuery || requestedVegType || requestsJain || spice.minSpiceLevel !== undefined || spice.maxSpiceLevel !== undefined || price.maxPriceRupees !== undefined || price.preferCheaper || eta.maxEtaMinutes !== undefined || requestAllergens.length) &&
    !/^(?:yes|no|ok(?:ay)?|sure|retry|hi|hello|hey)[.!?]*$/i.test(trimmed);

  const isSearchRequest = !isCartOrOrderCommand && (hasExplicitLead || (hasFoodDescriptor && !/\b(?:add|buy|order)\b/i.test(trimmed)));

  return {
    city: user.city,
    diet,
    requestedVegType: requestedVegType === "nonveg" ? "nonveg" : undefined,
    cuisine,
    dishQuery,
    requestedRestaurant,
    ...spice,
    ...price,
    ...eta,
    excludeAllergens: normalizeAllergens([...user.allergens, ...requestAllergens]),
    isSearchRequest,
    requestedDietConflictsWithProfile,
  };
}
