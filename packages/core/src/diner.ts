import { nameKey } from "./save.ts";

/** In a recap, these refer only to the Diner marked as the User. */
export const firstPerson = (text: string) => /^(i|me|my|mine|myself)$/.test(nameKey(text));

/** A pronoun alone cannot name a Diner or serve as a lasting alias. */
export const pronoun = (text: string) =>
  firstPerson(text) ||
  /^(we|us|our|ours|ourselves|you|your|yours|yourself|yourselves|he|him|his|himself|she|her|hers|herself|they|them|their|theirs|themself|themselves|it|its|itself)$/.test(
    nameKey(text),
  );
