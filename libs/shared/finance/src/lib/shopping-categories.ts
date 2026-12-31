import { z } from 'zod';

import { normalizedItemName } from './expense-items';
import { englishShoppingTerms, mexicanShoppingTerms } from './shopping-category-vocabulary';

export const shoppingCategories = [
  'produce',
  'meat-fish',
  'dairy-eggs',
  'bakery',
  'pantry',
  'frozen',
  'drinks',
  'cleaning',
  'personal-care',
  'household-needs',
  'uncategorized',
] as const;

export type ShoppingCategory = (typeof shoppingCategories)[number];

export const storedShoppingCategory = z
  .string()
  .max(24)
  .regex(/^[a-z]+(?:-[a-z]+)*(?![\s\S])/u)
  .refine((key) => key !== 'automatic');

export const shoppingCategoryChoice = z.union([z.literal('automatic'), storedShoppingCategory]);

type Language = 'es' | 'en';
type ShoppingTerm = { category: ShoppingCategory; language: Language | 'both'; length: number };

function simplePlural(word: string, language: Language): string {
  if (language === 'es') {
    if (word.endsWith('z')) {
      return `${word.slice(0, -1)}ces`;
    }

    return /[aeiou]$/u.test(word) ? `${word}s` : `${word}es`;
  }

  if (/[^aeiou]y$/u.test(word)) {
    return `${word.slice(0, -1)}ies`;
  }

  return /(?:s|x|z|ch|sh|potato|tomato)$/u.test(word) ? `${word}es` : `${word}s`;
}

function registerTerm(terms: Map<string, ShoppingTerm>, key: string, term: ShoppingTerm) {
  const previous = terms.get(key);

  if (!previous) {
    terms.set(key, term);

    return;
  }

  // A word shared by the two languages can name different products, as with "tuna".
  const category = previous.category === term.category ? term.category : 'uncategorized';
  const language = previous.language === term.language ? term.language : 'both';

  terms.set(key, { ...term, category, language });
}

function addVocabulary(
  terms: Map<string, ShoppingTerm>,
  vocabulary: Record<ShoppingCategory, string>,
  language: Language,
) {
  let maxWords = 0;

  for (const category of shoppingCategories) {
    const entries = vocabulary[category]
      .split(/[|\n]+/u)
      .map(normalizedItemName)
      .filter(Boolean);

    for (const text of entries) {
      const words = text.split(' ');
      const term = { category, language, length: words.length };
      const head = language === 'es' ? 0 : words.length - 1;

      maxWords = Math.max(maxWords, term.length);
      words[head] = simplePlural(words[head], language);
      registerTerm(terms, text, term);
      registerTerm(terms, words.join(' '), term);
    }
  }

  return maxWords;
}

const terms = new Map<string, ShoppingTerm>();
const maxWords = Math.max(
  addVocabulary(terms, mexicanShoppingTerms, 'es'),
  addVocabulary(terms, englishShoppingTerms, 'en'),
);
const qualifiers = new Set(['a', 'al', 'de', 'del', 'con', 'para', 'sin', 'with', 'without', 'for']);
const conjunctions = new Set(['y', 'o', 'and', 'or', '&', '/', '+']);
const freezerWords = new Set(['frozen', 'congelado', 'congelados', 'congelada', 'congeladas']);
const foodCategories = new Set<ShoppingCategory>(['produce', 'meat-fish', 'dairy-eggs', 'bakery', 'pantry', 'drinks']);

function longestTerm(words: string[], start: number): ShoppingTerm | undefined {
  let key = words[start];
  let longest = terms.get(key);

  for (let next = start + 1; next < Math.min(start + maxWords, words.length); next++) {
    key += ` ${words[next]}`;
    longest = terms.get(key) ?? longest;
  }

  return longest;
}

function scanShoppingHead(words: string[]) {
  const matches: ShoppingTerm[] = [];
  let frozen = false;
  let joined = false;

  for (let index = 0; index < words.length; index++) {
    const word = words[index];

    // A phrase starting at the head can include a qualifier, e.g. "crema de cacahuate".
    if (matches.length && qualifiers.has(word)) {
      break;
    }

    frozen ||= freezerWords.has(word);
    joined ||= matches.length > 0 && conjunctions.has(word);

    const term = longestTerm(words, index);

    if (term) {
      matches.push(term);
      index += term.length - 1;
    }
  }

  return { matches, frozen, joined };
}

export function suggestShoppingCategory(name: string): ShoppingCategory | undefined {
  const words = normalizedItemName(name).match(/[a-z0-9]+|[&/+]/gu) ?? [];
  const { matches, frozen, joined } = scanShoppingHead(words);
  const candidates = matches.filter(({ length }) => length > 1);
  const main = candidates.length ? candidates : matches;
  const first = main[0];

  if (!first || (joined && matches.some(({ category }) => category !== first.category))) {
    return undefined;
  }

  const last = main.at(-1)!;
  const { category } = first.language === 'es' ? first : last;

  if (category === 'uncategorized') {
    return undefined;
  }

  return frozen && foodCategories.has(category) ? 'frozen' : category;
}

type ShoppingCategoryItem = { name: string; category?: string };

export function shoppingItemCategory({ name, category }: ShoppingCategoryItem): ShoppingCategory {
  if (category === undefined) {
    return suggestShoppingCategory(name) ?? 'uncategorized';
  }

  return shoppingCategories.find((key) => key === category) ?? 'uncategorized';
}

export const shoppingCategoryReadFields = {
  effectiveCategory: z.enum(shoppingCategories),
  categoryExplicit: z.boolean(),
};

export function describeShoppingCategory(item: ShoppingCategoryItem) {
  return {
    effectiveCategory: shoppingItemCategory(item),
    categoryExplicit: item.category !== undefined,
  };
}

export function applyShoppingCategory<T extends { category?: string }>(item: T, previous?: string) {
  const { category = previous, ...fields } = item;

  return { ...fields, ...(category !== undefined && category !== 'automatic' && { category }) };
}

export function groupShoppingItems<T extends ShoppingCategoryItem>(
  items: readonly T[],
  estimate: (item: T) => bigint | undefined,
) {
  const groups = new Map<ShoppingCategory, { category: ShoppingCategory; items: T[]; subtotal?: bigint }>();

  for (const item of items) {
    const category = shoppingItemCategory(item);
    const group = groups.get(category) ?? { category, items: [] };
    const amount = estimate(item);

    group.items.push(item);

    if (amount !== undefined) {
      group.subtotal = (group.subtotal ?? 0n) + amount;
    }

    groups.set(category, group);
  }

  return shoppingCategories.flatMap((category) => {
    const group = groups.get(category);

    return group ? [group] : [];
  });
}
