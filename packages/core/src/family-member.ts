/** First-person references identify only the Family member marked as the User. */
export const firstPerson = (text: string) => /^(i|me|my|mine|myself)$/i.test(text);

/** A pronoun alone cannot name a Family member or serve as a lasting alias. */
export const pronoun = (text: string) =>
  firstPerson(text) ||
  /^(we|us|our|ours|ourselves|you|your|yours|yourself|yourselves|he|him|his|himself|she|her|hers|herself|they|them|their|theirs|themself|themselves|it|its|itself)$/i.test(
    text,
  );
