/**
 * Amharic for the errors of the marketplace round (joined into i18n-errors.ts). First draft: a
 * native speaker should read it before it is final.
 */
export const MARKET_AM: Record<string, string> = {
  // Bans
  "You can't take part in this for now. See Settings for why and until when.":
    "ለጊዜው በዚህ መሳተፍ አይችሉም። ምክንያቱንና እስከ መቼ እንደሆነ በቅንብሮች ይመልከቱ።",
  "Your shop can't use this for now.": "ሱቅዎ ለጊዜው ይህን መጠቀም አይችልም።",
  "Choose what it covers.": "ምን እንደሚያካትት ይምረጡ።",
  "You can't ban yourself.": "እራስዎን ማገድ አይችሉም።",
  "Person not found.": "ሰውየው አልተገኘም።",
  "This person works for Yene Store. Take them off the team first.": "ይህ ሰው ለየኔ ስቶር ይሠራል። መጀመሪያ ከቡድኑ ያስወጡ።",
  "This ban wasn't found.": "ይህ እገዳ አልተገኘም።",
  "Another person must decide about you.": "ስለ እርስዎ ሌላ ሰው መወሰን አለበት።",
  "This ban is already over.": "ይህ እገዳ አብቅቷል።",
  "This mark wasn't found.": "ይህ ምልክት አልተገኘም።",
  "Someone already decided this.": "ይህን ሌላ ሰው አስቀድሞ ወስኗል።",
  "This warning wasn't found.": "ይህ ማስጠንቀቂያ አልተገኘም።",
  "Only a super admin can ban.": "ማገድ የሚችለው ዋና አስተዳዳሪ ብቻ ነው።",
  "Use a number from 0 to 3650.": "ከ0 እስከ 3650 ያለ ቁጥር ይጠቀሙ።",
  "This page wasn't found.": "ይህ ገጽ አልተገኘም።",
  // Prices
  "Discount codes don't work on items with a special price.": "የቅናሽ ኮዶች ልዩ ዋጋ ባላቸው ዕቃዎች ላይ አይሠሩም።",
  // Wholesale prices
  "Wholesale prices come with a bigger plan.": "የጅምላ ዋጋ ከትልቅ ጥቅል ጋር ይመጣል።",
  "This shop takes requests, not orders.": "ይህ ሱቅ ጥያቄ እንጂ ትዕዛዝ አይቀበልም።",
  "At most 4 steps.": "ቢበዛ 4 ደረጃዎች።",
  "The price of this item changed. Check the steps and save again.":
    "የዚህ ዕቃ ዋጋ ተቀይሯል። ደረጃዎቹን አይተው እንደገና ያስቀምጡ።",
  "A step can start at 1,000 pieces at most.": "አንድ ደረጃ ቢበዛ ከ1,000 ፍሬ ሊጀምር ይችላል።",
  "A bigger number must always have a lower price.": "ብዛቱ ሲጨምር ዋጋው ሁልጊዜ መቀነስ አለበት።",
  "The price must stay above 0 for every version.": "ዋጋው ለሁሉም ዓይነት ከ0 በላይ መሆን አለበት።",
  "The first step starts at 2 pieces or more.": "የመጀመሪያው ደረጃ ከ2 ፍሬ ወይም ከዚያ በላይ ይጀምራል።",
  "Each step needs a bigger number than the one before.": "እያንዳንዱ ደረጃ ከቀድሞው የሚበልጥ ብዛት ይፈልጋል።",
};

/** Sentences with a number in them (joined to AM_PATTERNS in i18n-errors.ts). */
export const MARKET_PATTERNS: Array<[RegExp, string]> = [
  [/^The shop sells this from (\d+) pieces\.$/, "ሱቁ ይህን የሚሸጠው ከ$1 ፍሬ ጀምሮ ነው።"],
];
