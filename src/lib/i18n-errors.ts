/**
 * Error messages in the person's language. The app sends its language in Accept-Language; a
 * message without a translation stays English (the same rule as the app's own words).
 *
 * The Amharic is a first draft and needs a native speaker's read before buyers see it.
 */
import { MARKET_AM, MARKET_PATTERNS } from "./i18n-errors-market";

type Lang = "am" | "en";

export function langOf(header: string | undefined | null): Lang {
  return header && /^am\b/i.test(header.trim()) ? "am" : "en";
}

const AM: Record<string, string> = {
  "1 of these is held by a new order. Stock can't go below 1.":
    "ከእነዚህ 1ዱ ለአዲስ ትዕዛዝ ተይዟል። ክምችቱ ከ1 በታች መሆን አይችልም።",
  "A combination is listed twice.": "አንድ ጥምረት ሁለት ጊዜ ተዘርዝሯል።",
  "Only the owner can change what items cost.": "የዕቃዎችን መግዣ ዋጋ መቀየር የሚችለው ባለቤቱ ብቻ ነው።",
  "Not found.": "አልተገኘም።",
  "Please reload the page and try again.": "እባክዎ ገጹን እንደገና ይክፈቱና ይሞክሩ።",
  "There is no room for another part of this kind.": "የዚህ ዓይነት ሌላ ክፍል ለመጨመር ቦታ የለም።",
  "It must end after it starts.": "መጨረሻው ከመጀመሪያው በኋላ መሆን አለበት።",
  "Someone else changed this page. Reload to see it.": "ሌላ ሰው ይህን ገጽ ቀይሮታል። ለማየት እንደገና ይክፈቱት።",
  "Holiday looks come with a bigger plan.": "የበዓል ገጽታዎች ከትልቅ ዕቅድ ጋር ይመጣሉ።",
  "Discount codes come with a bigger plan.": "የቅናሽ ኮዶች ከትልቅ ዕቅድ ጋር ይመጣሉ።",
  "The photo didn't finish uploading. Try again.": "ፎቶው ተልኮ አላለቀም። እንደገና ይሞክሩ።",
  "Posting in your channel or group comes with a bigger plan.": "በቻናልዎ ወይም በግሩፕዎ መለጠፍ ከትልቅ ዕቅድ ጋር ይመጣል።",
  "Posting in channels and groups is paused for now. They stay connected.":
    "በቻናሎች እና በግሩፖች መለጠፍ ለጊዜው ቆሟል። እንደተገናኙ ይቆያሉ።",
  "This group is gone.": "ይህ የቃላት ቡድን ተሰርዟል።",
  "The list of hidden searches is full.": "የተደበቁ ፍለጋዎች ዝርዝር ሞልቷል።",
  "Too few people searched for this to tell shops about it.": "ይህን የፈለጉ ሰዎች ጥቂት ስለሆኑ ለሱቆች መንገር አይቻልም።",
  "A word can have up to 40 letters.": "አንድ ቃል እስከ 40 ፊደላት ሊኖረው ይችላል።",
  "Choose a category from the list.": "ከዝርዝሩ ዓይነት ይምረጡ።",
  "Write the name in Amharic letters.": "ስሙን በአማርኛ ፊደላት ይጻፉ።",
  "Choose a search.": "ፍለጋ ይምረጡ።",
  "A group needs at least two words.": "አንድ ቡድን ቢያንስ ሁለት ቃላት ያስፈልጉታል።",
  "Write the word shops use.": "ሱቆች የሚጠቀሙበትን ቃል ይጻፉ።",
  "Those are the same word already.": "እነዚህ አስቀድሞ አንድ ቃል ናቸው።",
  "This channel or group isn't connected any more.": "ይህ ቻናል ወይም ግሩፕ ከእንግዲህ አልተገናኘም።",
  "The first hour must be before the last.": "የመጀመሪያው ሰዓት ከመጨረሻው በፊት መሆን አለበት።",
  "The bot needs the right to add members for this.": "ለዚህ ቦቱ አባላትን የመጨመር ፈቃድ ያስፈልገዋል።",
  "The bot can't post in one of these any more. Fix it first.":
    "ቦቱ ከእነዚህ በአንዱ ላይ ከእንግዲህ መለጠፍ አይችልም። መጀመሪያ ያስተካክሉት።",
  "That's a lot of posts for one day. Try again tomorrow.": "ይህ ለአንድ ቀን ብዙ ልጥፍ ነው። ነገ ይሞክሩ።",
  "Buyers can't see this item, so it can't be posted.": "ገዢዎች ይህን ዕቃ ማየት ስለማይችሉ ሊለጠፍ አይችልም።",
  "Write 2 to 500 letters.": "ከ2 እስከ 500 ፊደላት ይጻፉ።",
  "Choose where to send it.": "የት እንደሚላክ ይምረጡ።",
  "This discount code is for people who follow the shop.": "ይህ የቅናሽ ኮድ ሱቁን ለሚከተሉ ሰዎች ነው።",
  "This discount code doesn't work here.": "ይህ የቅናሽ ኮድ እዚህ አይሠራም።",
  "This discount code has ended.": "ይህ የቅናሽ ኮድ ጊዜው አልፏል።",
  "This discount code was used up.": "ይህ የቅናሽ ኮድ አልቋል።",
  "You already used this discount code.": "ይህን የቅናሽ ኮድ አስቀድመው ተጠቅመዋል።",
  "The discount changed. Please check your cart.": "ቅናሹ ተቀይሯል። እባክዎ ዘንቢልዎን ይመልከቱ።",
  "Too many tries. Please wait a few minutes.": "ብዙ ጊዜ ሞክረዋል። እባክዎ ጥቂት ደቂቃ ይጠብቁ።",
  "A code is 3 to 16 English letters and numbers.": "ኮድ ከ3 እስከ 16 የእንግሊዝኛ ፊደላትና ቁጥሮች ነው።",
  "Choose a percent or an amount.": "በመቶኛ ወይም መጠን ይምረጡ።",
  "Choose 1 to 90 percent.": "ከ1 እስከ 90 በመቶ ይምረጡ።",
  "Type the amount in whole birr.": "መጠኑን በሙሉ ብር ይጻፉ።",
  "The smallest order must be at least twice the discount.": "ትንሹ ትዕዛዝ ቢያንስ የቅናሹ እጥፍ መሆን አለበት።",
  "Choose a later day.": "የሚቀጥል ቀን ይምረጡ።",
  "You already have this code.": "ይህ ኮድ አስቀድሞ አለዎት።",
  "That's the most codes a shop can have. Remove an old one first.":
    "አንድ ሱቅ ሊኖረው የሚችለው ከፍተኛው የኮድ ቁጥር ይህ ነው። መጀመሪያ አሮጌ ያስወግዱ።",
  "Please agree to the terms to continue.": "ለመቀጠል እባክዎ በውሎቹ ይስማሙ።",
  "This person isn't in your credit book.": "ይህ ሰው በዱቤ መዝገብዎ ውስጥ የለም።",
  "The credit book is full.": "የዱቤ መዝገቡ ሞልቷል።",
  "This line was already taken back.": "ይህ መስመር አስቀድሞ ተሰርዟል።",
  "This came from a sale. Take the sale back instead.": "ይህ ከሽያጭ የመጣ ነው። በምትኩ ሽያጩን ይሰርዙ።",
  "They already paid some of this back. Take that payment back first.":
    "ከዚህ የተወሰነውን አስቀድመው ከፍለዋል። መጀመሪያ ያንን ክፍያ ይሰርዙ።",
  "They owe nothing now.": "አሁን ምንም ዕዳ የለባቸውም።",
  "They were reminded in the last 3 days. Wait a little, or call them.":
    "ባለፉት 3 ቀናት ውስጥ ማስታወሻ ተልኮላቸዋል። ትንሽ ይጠብቁ ወይም ይደውሉላቸው።",
  "The bot can't write to this person. Please call them.": "ቦቱ ለዚህ ሰው መላክ አይችልም። እባክዎ ይደውሉላቸው።",
  "This entry was already taken back.": "ይህ መዝገብ አስቀድሞ ተሰርዟል።",
  "Some of these were already sold, so this can't be taken back. Change the stock on the item instead.":
    "ከእነዚህ የተወሰኑት ስለተሸጡ ይህን መሰረዝ አይቻልም። በምትኩ የዕቃውን ብዛት ይቀይሩ።",
  "This was already stopped.": "ይህ አስቀድሞ ቆሟል።",
  "One of these items is no longer in your shop.": "ከእነዚህ ዕቃዎች አንዱ በሱቅዎ ውስጥ የለም።",
  "Not that many left. Some may be held for a new order. Check the stock.":
    "ያን ያህል አልቀረም። የተወሰኑት ለአዲስ ትዕዛዝ ተይዘው ሊሆን ይችላል። ክምችቱን ያረጋግጡ።",
  "A price changed just now. Check the total and save again.": "አንድ ዋጋ አሁን ተቀይሯል። ጠቅላላውን አረጋግጠው እንደገና ያስቀምጡ።",
  "This code is over. Make a new one on the computer.": "ይህ ኮድ ጊዜው አልፏል። በኮምፒውተሩ ላይ አዲስ ያውጡ።",
  "The computer version is for people who run a shop.": "የኮምፒውተሩ ገጽ ሱቅ ለሚያስተዳድሩ ሰዎች ነው።",
  "That isn't the number on the computer. Make a new code there.":
    "ይህ በኮምፒውተሩ ላይ ያለው ቁጥር አይደለም። እዚያ አዲስ ኮድ ያውጡ።",
  "Yene Store can't write to you yet. On your phone, open Yene Store, then Shop, then Shop page.":
    "የኔ ስቶር ገና ሊጽፍልዎ አይችልም። በስልክዎ የኔ ስቶርን፣ ከዚያ ሱቅ፣ ከዚያ የሱቅ ገጽን ይክፈቱ።",
  "This computer was signed out.": "ይህ ኮምፒውተር ወጥቷል።",
  "Do this in Yene Store on your phone.": "ይህን በስልክዎ በየኔ ስቶር ውስጥ ያድርጉ።",
  "The computer version comes with a bigger plan.": "የኮምፒውተሩ ገጽ ከትልቅ ዕቅድ ጋር ይመጣል።",
  "An item is listed twice.": "አንድ ዕቃ ሁለት ጊዜ ተዘርዝሯል።",
  "This shop's items aren't counted in stock.": "የዚህ ሱቅ ዕቃዎች ክምችት አይቆጠርም።",
  "One of these items is gone. Reload the page.": "ከእነዚህ ዕቃዎች አንዱ የለም። ገጹን እንደገና ይክፈቱ።",
  "Sale not found.": "ሽያጩ አልተገኘም።",
  "This sale was already taken back.": "ይህ ሽያጭ አስቀድሞ ተሰርዟል።",
  "Only the owner or a manager can take this sale back.": "ይህን ሽያጭ መሰረዝ የሚችለው ባለቤቱ ወይም ሥራ አስኪያጅ ብቻ ነው።",
  "This sale was already saved as it was before. To change it, take it back in Money and sell again.":
    "ይህ ሽያጭ ቀድሞ እንደነበረው ተመዝግቧል። ለመቀየር በገንዘብ ውስጥ ይመልሱትና እንደገና ይሽጡ።",
  "Something was sold or paid just now. Check the new amount.": "አሁን የተሸጠ ወይም የተከፈለ ነገር አለ። አዲሱን መጠን ያረጋግጡ።",
  "Pick a day.": "ቀን ይምረጡ።",
  "Pick today or an earlier day.": "ዛሬን ወይም ያለፈ ቀን ይምረጡ።",
  "Pick a day within the last year.": "ባለፈው አንድ ዓመት ውስጥ ያለ ቀን ይምረጡ።",
  "The photo didn't finish uploading. Add it again.": "ፎቶው ሙሉ በሙሉ አልተጫነም። እንደገና ያስገቡ።",
  "Only an expense can repeat.": "በየወሩ ሊደጋገም የሚችለው ወጪ ብቻ ነው።",
  "Write the person's name.": "የሰውየውን ስም ይጻፉ።",
  "Type an Ethiopian mobile number, like 0911 23 45 67.": "የኢትዮጵያ ሞባይል ቁጥር ያስገቡ፤ ለምሳሌ 0911 23 45 67።",
  "This is more than they owe.": "ይህ ካለባቸው ዕዳ ይበልጣል።",
  "At most 1,000 of one item in a sale.": "በአንድ ሽያጭ ከአንድ ዕቃ ቢበዛ 1,000።",
  "The discount is more than the sale.": "ቅናሹ ከሽያጩ ይበልጣል።",
  "What was paid doesn't add up to the total.": "የተከፈለው ከጠቅላላው ጋር አይመሳሰልም።",
  "Choose who is buying on credit.": "በዱቤ የሚገዛውን ሰው ይምረጡ።",
  "A few files were sent already. Please wait a few minutes.": "ጥቂት ፋይሎች ተልከዋል። እባክዎ ጥቂት ደቂቃዎች ይጠብቁ።",
  "A message was just sent. Wait a minute before sending another.":
    "አሁን መልእክት ተልኳል። ሌላ ከመላክዎ በፊት አንድ ደቂቃ ይጠብቁ።",
  "A new product can't reuse existing combinations.": "አዲስ ምርት ያሉ ጥምረቶችን መጠቀም አይችልም።",
  "A payment of yours is still being checked or paid back. You can delete your account once it is settled.":
    "ክፍያዎ ገና እየተፈተሸ ወይም እየተመለሰ ነው። ሲጠናቀቅ መለያዎን መሰረዝ ይችላሉ።",
  "A photo didn't finish uploading. Add it again.": "አንድ ፎቶ መጫኑን አልጨረሰም። እንደገና ያክሉት።",
  "A photo is already used by another product.": "አንድ ፎቶ በሌላ ምርት ላይ ተጠቅሟል።",
  "A photo is listed twice.": "አንድ ፎቶ ሁለት ጊዜ ተዘርዝሯል።",
  "A photo isn't from this shop.": "አንድ ፎቶ የዚህ ሱቅ አይደለም።",
  "A plan name is 2 to 40 letters.": "የዕቅድ ስም ከ2 እስከ 40 ፊደላት ነው።",
  "A product without options has one price.": "አማራጭ የሌለው ምርት አንድ ዋጋ አለው።",
  "Account not found.": "መለያው አልተገኘም።",
  'This shop is free for life and owes nothing. Reject this payment with "Money received, send it back" on.':
    "ይህ ሱቅ ለዘለቄታው ነፃ ነው፤ ምንም ዕዳ የለበትም። ይህን ክፍያ «ገንዘቡ ደርሷል፣ ይመለስ» በርቶ ውድቅ ያድርጉት።",
  "Add a complete Telebirr or bank account before switching the paywall on.":
    "የክፍያ ሥርዓቱን ከማብራትዎ በፊት ሙሉ የቴሌብር ወይም የባንክ ሂሳብ ያክሉ።",
  "Add a price.": "ዋጋ ያክሉ።",
  "Already hidden.": "አስቀድሞ ተደብቋል።",
  "Already shown.": "አስቀድሞ ይታያል።",
  "An opening fee is confirmed by approving the shop request.": "የመክፈቻ ክፍያ የሚረጋገጠው የሱቁን ጥያቄ በማጽደቅ ነው።",
  "An opening fee is handled on the shop request (ask for more or decline).":
    "የመክፈቻ ክፍያ የሚታየው በሱቁ ጥያቄ ላይ ነው (ተጨማሪ ይጠይቁ ወይም ውድቅ ያድርጉ)።",
  "Another reviewer must decide on your own request.": "በራስዎ ጥያቄ ላይ ሌላ ገምጋሚ መወሰን አለበት።",
  "Another staff member must check a payment for your own shop.": "የራስዎን ሱቅ ክፍያ ሌላ ሠራተኛ መፈተሽ አለበት።",
  "Another staff member must decide about the badge for a shop you work or worked for.":
    "ለሚሠሩበት ወይም ለሠሩበት ሱቅ ምልክቱን ሌላ ሠራተኛ መወሰን አለበት።",
  "Another staff member must hide or show reviews of a shop you work or worked for.":
    "የሚሠሩበትን ወይም የሠሩበትን ሱቅ ግምገማዎች ሌላ ሠራተኛ መደበቅ ወይም ማሳየት አለበት።",
  "Another staff member must handle reports about a shop you work or worked for, or that you sent.":
    "ስለሚሠሩበት ወይም ስለሠሩበት ሱቅ፣ ወይም እርስዎ ስለላኩት ሪፖርት ሌላ ሠራተኛ መያዝ አለበት።",
  "Another staff member must allow an item from a shop you work or worked for.":
    "ከሚሠሩበት ወይም ከሠሩበት ሱቅ ዕቃን ሌላ ሠራተኛ መፍቀድ አለበት።",
  "Bad page.": "የተሳሳተ ገጽ።",
  "Bad search.": "የተሳሳተ ፍለጋ።",
  "Bad status filter.": "የተሳሳተ የሁኔታ ማጣሪያ።",
  "Bad status.": "የተሳሳተ ሁኔታ።",
  "Bad type.": "የተሳሳተ ዓይነት።",
  "Block not found.": "እገዳው አልተገኘም።",
  "Buyer not found.": "ገዢው አልተገኘም።",
  "Check the opening fee.": "የመክፈቻ ክፍያውን ያረጋግጡ።",
  "Check the prices.": "ዋጋዎቹን ያረጋግጡ።",
  "Choose 1 to 5 stars.": "ከ1 እስከ 5 ኮከብ ይምረጡ።",
  "Choose 1, 3, 6 or 12 months.": "1፣ 3፣ 6 ወይም 12 ወር ይምረጡ።",
  "Choose a date in the next 10 years.": "በሚቀጥሉት 10 ዓመታት ውስጥ ቀን ይምረጡ።",
  "Choose a date.": "ቀን ይምረጡ።",
  "Choose a later date.": "ከዚህ በኋላ ያለ ቀን ይምረጡ።",
  "Choose a plan.": "ዕቅድ ይምረጡ።",
  "Choose a type.": "ዓይነት ይምረጡ።",
  "Choose how you paid.": "እንዴት እንደከፈሉ ይምረጡ።",
  "Choose licence or ID first.": "መጀመሪያ ንግድ ፈቃድ ወይም መታወቂያ ይምረጡ።",
  "Choose one of the ways to pay shown.": "ከሚታዩት የክፍያ መንገዶች አንዱን ይምረጡ።",
  "Choose your area and type the address.": "አካባቢዎን ይምረጡና አድራሻውን ይጻፉ።",
  "Couldn't confirm the number. Try again.": "ቁጥሩን ማረጋገጥ አልተቻለም። እንደገና ይሞክሩ።",
  "Couldn't find a free shop link. Try again.": "ነፃ የሱቅ ሊንክ አልተገኘም። እንደገና ይሞክሩ።",
  "Days of grace: 0 to 30.": "የእፎይታ ቀናት፦ ከ0 እስከ 30።",
  "Each area needs a name (2 to 60 letters).": "እያንዳንዱ አካባቢ ስም ያስፈልገዋል (ከ2 እስከ 60 ፊደላት)።",
  "Enter an Ethiopian mobile number, like 0911 234 567.": "የኢትዮጵያ ሞባይል ቁጥር ያስገቡ፤ ለምሳሌ 0911 234 567።",
  "Every combination needs a value for each option.": "እያንዳንዱ ጥምረት ለእያንዳንዱ አማራጭ ዋጋ ያስፈልገዋል።",
  "Every rule must be met before you apply.": "ከማመልከትዎ በፊት ሁሉም ደንቦች መሟላት አለባቸው።",
  "Finish the steps marked as needed before opening.": "ከመክፈትዎ በፊት አስፈላጊ የተባሉትን ደረጃዎች ይጨርሱ።",
  "Followers reached: a number, or no limit.": "የሚደርሳቸው ተከታዮች፦ ቁጥር፣ ወይም ገደብ የለም።",
  "Free months: 0 to 24.": "ነፃ ወራት፦ ከ0 እስከ 24።",
  "Give at least one plan a monthly price before switching the paywall on.":
    "የክፍያ ሥርዓቱን ከማብራትዎ በፊት ቢያንስ ለአንድ ዕቅድ ወርሃዊ ዋጋ ይስጡ።",
  "Give the product a name.": "ለምርቱ ስም ይስጡ።",
  "Item not found.": "ዕቃው አልተገኘም።",
  "Keep at least one line.": "ቢያንስ አንድ መስመር ይተዉ።",
  "Keep delivery or pickup on, so buyers can get their order.": "ገዢዎች ትዕዛዛቸውን እንዲያገኙ ማድረስ ወይም መውሰድን ያብሩ።",
  "Many people are ordering this right now. Please try again in a little while.":
    "አሁን ብዙ ሰዎች ይህን እያዘዙ ነው። እባክዎ ትንሽ ቆይተው እንደገና ይሞክሩ።",
  "New shop sign-ups are closed for now. Please try again later.": "አዲስ የሱቅ ምዝገባ ለጊዜው ተዘግቷል። እባክዎ ቆይተው ይሞክሩ።",
  "New shops can't open just now. Your setup is saved; try again later.":
    "አዲስ ሱቆች አሁን መከፈት አይችሉም። ዝግጅትዎ ተቀምጧል፤ ቆይተው ይሞክሩ።",
  "Nobody to send this to yet.": "ይህን የሚቀበል ሰው ገና የለም።",
  "None of your followers can get a post right now: they already had today's message from your shop, or turned posts off. Try again tomorrow.":
    "አሁን ማንም ተከታይዎ ልጥፍ ሊደርሰው አይችልም፦ የዛሬውን መልእክት ከሱቅዎ አግኝተዋል ወይም ልጥፎችን አጥፍተዋል። ነገ እንደገና ይሞክሩ።",
  "Not available.": "አይገኝም።",
  "Not enough stock left to confirm this order.": "ይህን ትዕዛዝ ለማረጋገጥ በቂ ክምችት የለም።",
  "Only Yene Store staff can open this.": "ይህን መክፈት የሚችሉት የየኔ ስቶር ሠራተኞች ብቻ ናቸው።",
  "Only a super admin can change the staff.": "ሠራተኞችን መቀየር የሚችለው ዋና አስተዳዳሪ ብቻ ነው።",
  "Open the shop before applying for the badge.": "ለምልክቱ ከማመልከትዎ በፊት ሱቁን ይክፈቱ።",
  "Open your shop first. Your free time starts when it opens, and you pay after that.":
    "መጀመሪያ ሱቅዎን ይክፈቱ። ነፃ ጊዜዎ የሚጀምረው ሲከፈት ነው፤ ከዚያ በኋላ ይከፍላሉ።",
  "Order not found.": "ትዕዛዙ አልተገኘም።",
  "Ordering is paused for a short while. Please try again soon.": "ማዘዝ ለአጭር ጊዜ ቆሟል። እባክዎ በቅርቡ እንደገና ይሞክሩ።",
  "Paying in the app isn't open right now.": "በመተግበሪያው መክፈል አሁን አይቻልም።",
  "Payment not found.": "ክፍያው አልተገኘም።",
  "Photo not found.": "ፎቶው አልተገኘም።",
  "Photo uploads aren't set up yet.": "ፎቶ መጫን ገና አልተዘጋጀም።",
  "Pick a category from the list.": "ከዝርዝሩ ምድብ ይምረጡ።",
  "Pick a colour.": "ቀለም ይምረጡ።",
  "Pick a start date and an end date.": "የመጀመሪያና የመጨረሻ ቀን ይምረጡ።",
  "Pick a start date from 2024 on.": "ከ2024 ጀምሮ የመጀመሪያ ቀን ይምረጡ።",
  "Pick the city from the list.": "ከተማውን ከዝርዝሩ ይምረጡ።",
  "Pin the shop on the map again.": "ሱቁን በካርታው ላይ እንደገና ያመልክቱ።",
  "Plan not found.": "ዕቅዱ አልተገኘም።",
  "Please check the form.": "እባክዎ ቅጹን ያረጋግጡ።",
  "Please open this from Telegram.": "እባክዎ ይህን ከቴሌግራም ይክፈቱ።",
  "Please open your cart again.": "እባክዎ ጋሪዎን እንደገና ይክፈቱ።",
  "Product not found.": "ምርቱ አልተገኘም።",
  "Products: 1 to 100,000, or no limit.": "ምርቶች፦ ከ1 እስከ 100,000፣ ወይም ገደብ የለም።",
  "Report not found.": "ሪፖርቱ አልተገኘም።",
  "Request not found.": "ጥያቄው አልተገኘም።",
  "Review not found.": "ግምገማው አልተገኘም።",
  "Right now only businesses with a trade licence can apply.": "አሁን ማመልከት የሚችሉት የንግድ ፈቃድ ያላቸው ብቻ ናቸው።",
  "Send a JSON body.": "የJSON መልእክት ይላኩ።",
  "Share your phone number so the shop can reach you.": "ሱቁ እንዲያገኝዎ ስልክ ቁጥርዎን ያጋሩ።",
  "Shop not found.": "ሱቁ አልተገኘም።",
  "Some answers are still missing.": "አንዳንድ መልሶች ገና ይቀራሉ።",
  "Some items are no longer available.": "አንዳንድ ዕቃዎች ከአሁን በኋላ አይገኙም።",
  "Some prices changed. Please check your cart.": "አንዳንድ ዋጋዎች ተቀይረዋል። እባክዎ ጋሪዎን ያረጋግጡ።",
  "Someone else published a change while you were editing. Reload to see it.":
    "እርስዎ እያስተካከሉ ሳሉ ሌላ ሰው ለውጥ አትሟል። ለማየት እንደገና ይጫኑ።",
  "Someone else saved these settings while you were editing. Reload to see them.":
    "እርስዎ እያስተካከሉ ሳሉ ሌላ ሰው እነዚህን ቅንብሮች አስቀምጧል። ለማየት እንደገና ይጫኑ።",
  "Someone else saved this product while you were editing. Reload it to see their changes.":
    "እርስዎ እያስተካከሉ ሳሉ ሌላ ሰው ይህን ምርት አስቀምጧል። ለውጦቻቸውን ለማየት እንደገና ይጫኑት።",
  "Stock changed while you were editing (an order came in). Check it and save again.":
    "እርስዎ እያስተካከሉ ሳሉ ክምችቱ ተቀይሯል (ትዕዛዝ መጥቷል)። ያረጋግጡና እንደገና ያስቀምጡ።",
  "Switch on at least one area, or turn delivery off.": "ቢያንስ አንድ አካባቢ ያብሩ፣ ወይም ማድረስን ያጥፉ።",
  "Team: 1 to 20 people, or no limit.": "ቡድን፦ ከ1 እስከ 20 ሰዎች፣ ወይም ገደብ የለም።",
  "That invite is no longer waiting.": "ያ ግብዣ ከአሁን በኋላ በመጠበቅ ላይ አይደለም።",
  "That link is taken.": "ያ ሊንክ ተይዟል።",
  "That person isn't Yene Store staff.": "ያ ሰው የየኔ ስቶር ሠራተኛ አይደለም።",
  "That person isn't on the team.": "ያ ሰው በቡድኑ ውስጥ የለም።",
  "That place is outside Ethiopia. Pin the shop again.": "ያ ቦታ ከኢትዮጵያ ውጭ ነው። ሱቁን እንደገና ያመልክቱ።",
  "That shop link was just taken. Try again.": "ያ የሱቅ ሊንክ አሁን ተይዟል። እንደገና ይሞክሩ።",
  "The TIN has 10 digits.": "የግብር ከፋይ መለያ ቁጥር (TIN) 10 አሃዝ አለው።",
  "The address is too long.": "አድራሻው በጣም ረጅም ነው።",
  "The delivery fee changed. Please check your cart.": "የማድረሻ ክፍያው ተቀይሯል። እባክዎ ጋሪዎን ያረጋግጡ።",
  "The delivery time text is too long.": "የማድረሻ ጊዜው ጽሑፍ በጣም ረጅም ነው።",
  "The hours text is too long.": "የሥራ ሰዓቱ ጽሑፍ በጣም ረጅም ነው።",
  "The link can only be changed before the shop opens.": "ሊንኩን መቀየር የሚቻለው ሱቁ ከመከፈቱ በፊት ብቻ ነው።",
  "The link was changed too many times. Ask Yene Store if you need another.":
    "ሊንኩ ብዙ ጊዜ ተቀይሯል። ሌላ ካስፈለገዎ የየኔ ስቶርን ይጠይቁ።",
  "The logo didn't finish uploading. Try again.": "አርማው መጫኑን አልጨረሰም። እንደገና ይሞክሩ።",
  "The opening fee wasn't sent. Ask for more instead.": "የመክፈቻ ክፍያው አልተላከም። በምትኩ ተጨማሪ ይጠይቁ።",
  "The owner can't be removed.": "ባለቤቱ ሊወገድ አይችልም።",
  "The price before discount must be more than the price.": "ከቅናሽ በፊት ያለው ዋጋ ከዋጋው መብለጥ አለበት።",
  "The receipt photo didn't arrive. Add it again.": "የደረሰኙ ፎቶ አልደረሰም። እንደገና ያክሉት።",
  "The share kit is ready once the shop is open.": "የማጋሪያ ጥቅሉ ሱቁ ሲከፈት ዝግጁ ይሆናል።",
  "The share kit was sent a few times already. Try later.": "የማጋሪያ ጥቅሉ ጥቂት ጊዜ ተልኳል። ቆይተው ይሞክሩ።",
  "The shop changed. Open it again.": "ሱቁ ተቀይሯል። እንደገና ይክፈቱት።",
  "This shop was deleted.": "ይህ ሱቅ ተሰርዟል።",
  "This shop was already deleted.": "ይህ ሱቅ አስቀድሞ ተሰርዟል።",
  "Only receipts of a deleted shop or product can be closed as not received.":
    "እንዳልደረሰ ሊዘጉ የሚችሉት የተሰረዘ ሱቅ ወይም ዕቃ ደረሰኞች ብቻ ናቸው።",
  "Something changed at the same moment. Please try again.": "በዚያው ቅጽበት ሌላ ለውጥ ተደርጓል። እባክዎ እንደገና ይሞክሩ።",
  "Something else changed this shop at the same moment. Try again.":
    "በዚያው ቅጽበት ሌላ ለውጥ ሱቁ ላይ ተደርጓል። እንደገና ይሞክሩ።",
  "Another staff member must delete a shop you work or worked for.":
    "የሚሰሩበትን ወይም የሰሩበትን ሱቅ ሌላ ሠራተኛ መሰረዝ አለበት።",
  "Another staff member must delete products of a shop you work or worked for.":
    "የሚሰሩበትን ወይም የሰሩበትን ሱቅ ዕቃዎች ሌላ ሠራተኛ መሰረዝ አለበት።",
  "Type the shop's name exactly to delete it.": "ሱቁን ለመሰረዝ የሱቁን ስም በትክክል ይጻፉ።",
  "The shop doesn't deliver to that area.": "ሱቁ ወደዚያ አካባቢ አያደርስም።",
  "The shop isn't open now.": "ሱቁ አሁን ክፍት አይደለም።",
  "The shop name needs at least 2 characters.": "የሱቁ ስም ቢያንስ 2 ፊደላት ያስፈልገዋል።",
  "The shop type can't change once the shop has products.": "ሱቁ ምርቶች ካሉት በኋላ የሱቁ ዓይነት መቀየር አይችልም።",
  "The start date is after the end date.": "የመጀመሪያው ቀን ከመጨረሻው ቀን በኋላ ነው።",
  "There is already a category with this name.": "በዚህ ስም ምድብ አስቀድሞ አለ።",
  "There is no fee to pay.": "የሚከፈል ክፍያ የለም።",
  "There is no such setting.": "እንደዚህ ያለ ቅንብር የለም።",
  "There is no such switch.": "እንደዚህ ያለ ማብሪያ የለም።",
  "There is nothing to send.": "የሚላክ ነገር የለም።",
  "These options can't be used here.": "እነዚህ አማራጮች እዚህ መጠቀም አይቻልም።",
  "This alert isn't there any more.": "ይህ ማሳወቂያ ከአሁን በኋላ የለም።",
  "This block was already removed.": "ይህ እገዳ አስቀድሞ ተነስቷል።",
  "This buyer is already blocked on all shops.": "ይህ ገዢ በሁሉም ሱቆች ላይ አስቀድሞ ታግዷል።",
  "This buyer isn't blocked on all shops.": "ይህ ገዢ በሁሉም ሱቆች ላይ አልታገደም።",
  "This colour is too light for white button text. Pick a darker one.":
    "ይህ ቀለም ለነጭ የአዝራር ጽሑፍ በጣም ፈዛዛ ነው። ጠቆር ያለ ይምረጡ።",
  "This invite link isn't valid.": "ይህ የግብዣ ሊንክ ትክክል አይደለም።",
  "This invite was already used or has expired. Ask for a new link.":
    "ይህ ግብዣ አስቀድሞ ተጠቅሟል ወይም ጊዜው አልፏል። አዲስ ሊንክ ይጠይቁ።",
  "This item is no longer available.": "ይህ ዕቃ ከአሁን በኋላ አይገኝም።",
  "This job is no longer waiting to be tried again.": "ይህ ሥራ እንደገና ለመሞከር ከአሁን በኋላ አይጠብቅም።",
  "This logo can't be used. Upload it again.": "ይህን አርማ መጠቀም አይቻልም። እንደገና ይጫኑት።",
  "This message is no longer waiting to be tried again.": "ይህ መልእክት እንደገና ለመሞከር ከአሁን በኋላ አይጠብቅም።",
  "This number is already on the list.": "ይህ ቁጥር አስቀድሞ በዝርዝሩ ውስጥ አለ።",
  "This order has already moved on. Refresh to see it.": "ይህ ትዕዛዝ አስቀድሞ ወደ ቀጣዩ ደረጃ ሄዷል። ለማየት ያድሱ።",
  "This order is already confirmed. Please call the shop to change it.":
    "ይህ ትዕዛዝ አስቀድሞ ተረጋግጧል። ለመቀየር እባክዎ ሱቁን ይደውሉ።",
  "This page changed. Reload it and try again.": "ይህ ገጽ ተቀይሯል። እንደገና ይጫኑትና ይሞክሩ።",
  "This page was open too long. Close it and open the shop again.":
    "ይህ ገጽ ለረጅም ጊዜ ክፍት ነበር። ይዝጉትና ሱቁን እንደገና ይክፈቱ።",
  "This payment isn't waiting for a refund.": "ይህ ክፍያ ተመላሽ በመጠበቅ ላይ አይደለም።",
  "This payment was already checked.": "ይህ ክፍያ አስቀድሞ ተፈትሿል።",
  "This plan has no price yet.": "ይህ ዕቅድ ገና ዋጋ የለውም።",
  "This product changed. Reload it and try again.": "ይህ ምርት ተቀይሯል። እንደገና ይጫኑትና ይሞክሩ።",
  "This report is about the whole shop.": "ይህ ሪፖርት ስለ ሙሉ ሱቁ ነው።",
  "This report is already closed.": "ይህ ሪፖርት አስቀድሞ ተዘግቷል።",
  "This request is missing answers. Ask for more instead.": "ይህ ጥያቄ መልሶች ይጎድሉታል። በምትኩ ተጨማሪ ይጠይቁ።",
  "This request was already decided.": "በዚህ ጥያቄ ላይ አስቀድሞ ተወስኗል።",
  "This review already has your reply.": "ይህ ግምገማ አስቀድሞ የእርስዎ መልስ አለው።",
  "This shop doesn't deliver.": "ይህ ሱቅ አያደርስም።",
  "This shop doesn't offer pickup.": "ይህ ሱቅ ከሱቅ መውሰድ አያቀርብም።",
  "This shop has no owner any more (they deleted their account).": "ይህ ሱቅ ከአሁን በኋላ ባለቤት የለውም (መለያቸውን ሰርዘዋል)።",
  "This shop is already verified.": "ይህ ሱቅ አስቀድሞ ተረጋግጧል።",
  "This shop is closed.": "ይህ ሱቅ ተዘግቷል።",
  "This shop isn't there any more.": "ይህ ሱቅ ከእንግዲህ የለም።",
  "Which item?": "የትኛው ዕቃ?",
  "Shops already use this kind, so its options can only be added to or reordered.":
    "ሱቆች ይህን ዓይነት አስቀድመው ይጠቀማሉ፤ ስለዚህ አማራጮቹ ሊጨመሩ ወይም ቅደም ተከተላቸው ሊቀየር ብቻ ይችላል።",
  "Products are still priced that way, so that choice can't be removed.":
    "ዕቃዎች አሁንም በዚህ መንገድ ዋጋ ተሰጥቷቸዋል፤ ስለዚህ ይህ ምርጫ ሊወገድ አይችልም።",
  "This shop is not ready yet.": "ይህ ሱቅ ገና ዝግጁ አይደለም።",
  "This shop is paused because its plan has ended. It opens when your payment is confirmed.":
    "ይህ ሱቅ ዕቅዱ ስላበቃ ቆሟል። ክፍያዎ ሲረጋገጥ ይከፈታል።",
  "This shop is paused or closed, so it can't be opened here.": "ይህ ሱቅ ቆሟል ወይም ተዘግቷል፤ ስለዚህ እዚህ መክፈት አይቻልም።",
  "This shop isn't open yet, so there is nothing to pause.": "ይህ ሱቅ ገና ስላልተከፈተ የሚቆም ነገር የለም።",
  "This shop isn't taking orders right now.": "ይህ ሱቅ አሁን ትዕዛዝ እየተቀበለ አይደለም።",
  "This shop isn't verified.": "ይህ ሱቅ አልተረጋገጠም።",
  "This shop no longer meets every rule. Decline it with the reason.":
    "ይህ ሱቅ ከአሁን በኋላ ሁሉንም ደንቦች አያሟላም። ከምክንያቱ ጋር ውድቅ ያድርጉት።",
  "This shop's team is full.": "የዚህ ሱቅ ቡድን ሞልቷል።",
  "This transaction number was already sent. Check the number on your receipt.":
    "ይህ የግብይት ቁጥር አስቀድሞ ተልኳል። በደረሰኝዎ ላይ ያለውን ቁጥር ያረጋግጡ።",
  "Too many attempts. Please wait a moment.": "በጣም ብዙ ሙከራዎች። እባክዎ ትንሽ ይጠብቁ።",
  "Too many changes in a short time. Please wait.": "በአጭር ጊዜ ውስጥ በጣም ብዙ ለውጦች። እባክዎ ይጠብቁ።",
  "Too many checks. Please wait a moment.": "በጣም ብዙ ፍተሻዎች። እባክዎ ትንሽ ይጠብቁ።",
  "Too many invites waiting. Cancel one first.": "በጣም ብዙ ግብዣዎች በመጠበቅ ላይ ናቸው። መጀመሪያ አንዱን ይሰርዙ።",
  "Too many orders in a short time. Please wait.": "በአጭር ጊዜ ውስጥ በጣም ብዙ ትዕዛዞች። እባክዎ ይጠብቁ።",
  "Too many payments in a short time. Please wait.": "በአጭር ጊዜ ውስጥ በጣም ብዙ ክፍያዎች። እባክዎ ይጠብቁ።",
  "Too many photos in a short time. Please wait.": "በአጭር ጊዜ ውስጥ በጣም ብዙ ፎቶዎች። እባክዎ ይጠብቁ።",
  "Too many reports in a short time. Please wait a few minutes.":
    "በአጭር ጊዜ ውስጥ በጣም ብዙ ሪፖርቶች። እባክዎ ጥቂት ደቂቃዎች ይጠብቁ።",
  "Too many reports in a short time. Please wait.": "በአጭር ጊዜ ውስጥ በጣም ብዙ ሪፖርቶች። እባክዎ ይጠብቁ።",
  "Too many requests. Please wait a moment.": "በጣም ብዙ ጥያቄዎች። እባክዎ ትንሽ ይጠብቁ።",
  "Too many tries. Please wait.": "በጣም ብዙ ሙከራዎች። እባክዎ ይጠብቁ።",
  "Two payments are already waiting to be checked. Please wait for them.":
    "ሁለት ክፍያዎች ለመፈተሽ በመጠበቅ ላይ ናቸው። እባክዎ ይጠብቋቸው።",
  "Type at least two letters.": "ቢያንስ ሁለት ፊደላት ይጻፉ።",
  "Type something to search.": "ለመፈለግ የሆነ ነገር ይጻፉ።",
  "Type the amount for free delivery, or leave it empty.": "ለነፃ ማድረስ መጠኑን ይጻፉ፣ ወይም ባዶ ይተዉት።",
  "Type the transaction number exactly as on the receipt.": "የግብይት ቁጥሩን በደረሰኙ ላይ እንዳለ በትክክል ይጻፉ።",
  "Type where buyers pick up their order.": "ገዢዎች ትዕዛዛቸውን የሚወስዱበትን ቦታ ይጻፉ።",
  "Upload the photo again.": "ፎቶውን እንደገና ይጫኑ።",
  "Uploads aren't set up yet.": "መጫን ገና አልተዘጋጀም።",
  "Use 2 to 60 characters.": "ከ2 እስከ 60 ፊደላት ይጠቀሙ።",
  "We asked this business for more. Wait until they send it again.": "ከዚህ ንግድ ተጨማሪ ጠይቀናል። እንደገና እስኪልኩ ይጠብቁ።",
  "While the paywall is on, at least one plan must be offered with a price.":
    "የክፍያ ሥርዓቱ በርቶ ሳለ ቢያንስ አንድ ዕቅድ ከዋጋ ጋር መቅረብ አለበት።",
  "Write a Telegram username, like @yenestore_help.": "የቴሌግራም መጠሪያ ስም ይጻፉ፤ ለምሳሌ @yenestore_help።",
  "Write a short reason for the owner.": "ለባለቤቱ አጭር ምክንያት ይጻፉ።",
  "Write a short reason for the shop.": "ለሱቁ አጭር ምክንያት ይጻፉ።",
  "Write a short reply.": "አጭር መልስ ይጻፉ።",
  "Write at least a few words.": "ቢያንስ ጥቂት ቃላት ይጻፉ።",
  "Write the message first.": "መጀመሪያ መልእክቱን ይጻፉ።",
  "Write the reason in a few words.": "ምክንያቱን በጥቂት ቃላት ይጻፉ።",
  "Write what was done.": "የተደረገውን ይጻፉ።",
  "Write why it is hidden.": "ለምን እንደተደበቀ ይጻፉ።",
  "Yene Store already hid this item.": "የኔ ስቶር ይህን ዕቃ አስቀድሞ ደብቆታል።",
  "The shop already deleted this item.": "ሱቁ ይህን ዕቃ አስቀድሞ ሰርዞታል።",
  "This shop has added and deleted too many products to add more. Ask Yene Store for help.":
    "ይህ ሱቅ ብዙ ምርቶችን ጨምሮ ስለሰረዘ ተጨማሪ መጨመር አይችልም። ለእርዳታ የኔ ስቶርን ይጠይቁ።",
  "This item has an ad that is waiting, booked or running. You can delete it once the ad ends.":
    "ይህ ዕቃ በመጠበቅ ላይ ያለ፣ የተያዘ ወይም እየታየ ያለ ማስታወቂያ አለው። ማስታወቂያው ሲያበቃ መሰረዝ ይችላሉ።",
  "Yene Store didn't hide this item.": "የኔ ስቶር ይህን ዕቃ አልደበቀውም።",
  "Yene Store hid this item after a report, so it can't be shown. To ask about it, write to Yene Store.":
    "የኔ ስቶር ከሪፖርት በኋላ ይህን ዕቃ ደብቆታል፤ ስለዚህ ማሳየት አይቻልም። ለመጠየቅ ለየኔ ስቶር ይጻፉ።",
  "Yene Store isn't taking plan payments right now.": "የኔ ስቶር አሁን የዕቅድ ክፍያ እየተቀበለ አይደለም።",
  "Yene Store's staff is full.": "የየኔ ስቶር ሠራተኞች ሞልተዋል።",
  "You already applied. We'll message you.": "አስቀድመው አመልክተዋል። መልእክት እንልክልዎታለን።",
  "You already posted today. You can post again tomorrow.": "ዛሬ አስቀድመው ለጥፈዋል። ነገ እንደገና መለጠፍ ይችላሉ።",
  "You already reviewed this order.": "ይህን ትዕዛዝ አስቀድመው ገምግመዋል።",
  "You can review an order once it's delivered or you say you got it, for 90 days.":
    "ትዕዛዝን መገምገም የሚችሉት ሲደርስ ወይም እንደደረሰዎ ሲናገሩ ነው፤ ለ90 ቀናት።",
  "You can say you got it once the order is on its way or ready to pick up.":
    "እንደደረሰዎ መናገር የሚችሉት ትዕዛዙ በመንገድ ላይ ሲሆን ወይም ለመውሰድ ዝግጁ ሲሆን ነው።",
  "You can't block yourself.": "ራስዎን ማገድ አይችሉም።",
  "You can't change or remove yourself. Ask another super admin.":
    "ራስዎን መቀየር ወይም ማስወገድ አይችሉም። ሌላ ዋና አስተዳዳሪ ይጠይቁ።",
  "You can't follow a shop you work at.": "የሚሠሩበትን ሱቅ መከተል አይችሉም።",
  "You can't order from this shop. Please contact the shop.": "ከዚህ ሱቅ ማዘዝ አይችሉም። እባክዎ ሱቁን ያግኙ።",
  "You can't report your own shop.": "የራስዎን ሱቅ ሪፖርት ማድረግ አይችሉም።",
  "You can't review a shop you work at.": "የሚሠሩበትን ሱቅ መገምገም አይችሉም።",
  "You cancelled several orders at this shop today. Please try again tomorrow.":
    "ዛሬ በዚህ ሱቅ ብዙ ትዕዛዞችን ሰርዘዋል። እባክዎ ነገ እንደገና ይሞክሩ።",
  "You don't follow this shop.": "ይህን ሱቅ አይከተሉም።",
  "You have an order in progress. You can delete your account once it is finished or cancelled.":
    "በሂደት ላይ ያለ ትዕዛዝ አለዎት። ሲጠናቀቅ ወይም ሲሰረዝ መለያዎን መሰረዝ ይችላሉ።",
  "You own a shop on Yene Store. Ask Yene Store to close it first, then you can delete your account.":
    "በየኔ ስቶር ላይ ሱቅ አለዎት። መጀመሪያ የኔ ስቶር እንዲዘጋው ይጠይቁ፤ ከዚያ መለያዎን መሰረዝ ይችላሉ።",
  "You work for Yene Store. Ask a super admin to take you off the staff first.":
    "ለየኔ ስቶር ይሠራሉ። መጀመሪያ ዋና አስተዳዳሪ ከሠራተኞች እንዲያስወጣዎ ይጠይቁ።",
  "You're already Yene Store staff.": "አስቀድመው የየኔ ስቶር ሠራተኛ ነዎት።",
  "You're already on this shop's team.": "አስቀድመው በዚህ ሱቅ ቡድን ውስጥ ነዎት።",
  "You've already paid for your current plan. To change plans before it ends, ask Yene Store.":
    "ለአሁኑ ዕቅድዎ አስቀድመው ከፍለዋል። ከማብቃቱ በፊት ዕቅድ ለመቀየር የየኔ ስቶርን ይጠይቁ።",
  "Your account changed. Please open Yene Store again.": "መለያዎ ተቀይሯል። እባክዎ የኔ ስቶርን እንደገና ይክፈቱ።",
  "Your application was sent. We'll message you when it's checked.": "ማመልከቻዎ ተልኳል። ሲፈተሽ መልእክት እንልክልዎታለን።",
  "Your cart is empty.": "ጋሪዎ ባዶ ነው።",
  "Your closed shop still has orders in progress. Finish or cancel them first, then you can delete your account.":
    "የተዘጋው ሱቅዎ አሁንም በሂደት ላይ ያሉ ትዕዛዞች አሉት። መጀመሪያ ይጨርሷቸው ወይም ይሰርዟቸው፤ ከዚያ መለያዎን መሰረዝ ይችላሉ።",
  "Your session ended. Close and reopen the shop.": "ቆይታዎ አብቅቷል። ሱቁን ይዝጉና እንደገና ይክፈቱ።",
  "Your shop is free on Yene Store. There is nothing to pay.": "ሱቅዎ በየኔ ስቶር ላይ ነፃ ነው። የሚከፈል ነገር የለም።",
  "Your shop is paused because its plan has ended, so it can't post. It can again when your payment is confirmed.":
    "የሱቅዎ ዕቅድ ስላበቃ ሱቁ ቆሟል፣ ስለዚህ መለጠፍ አይችልም። ክፍያዎ ሲረጋገጥ እንደገና መለጠፍ ይችላል።",
  "Your shop isn't open, so it can't post.": "ሱቅዎ ክፍት ስላልሆነ መለጠፍ አይችልም።",
  "Your shop request is still being reviewed. You can delete your account once it is decided.":
    "የሱቅዎ ጥያቄ ገና እየተገመገመ ነው። ሲወሰን መለያዎን መሰረዝ ይችላሉ።",
  "Your shop type just changed. Reload and try again.": "የሱቅዎ ዓይነት አሁን ተቀይሯል። እንደገና ይጫኑና ይሞክሩ።",
  // Switched-off features.
  "Team invites are paused for now. Please try again later.": "የቡድን ግብዣዎች ለጊዜው ቆመዋል። እባክዎ ቆይተው ይሞክሩ።",
  "Photo uploads are paused for a short while. Please try again soon.":
    "ፎቶ መጫን ለአጭር ጊዜ ቆሟል። እባክዎ በቅርቡ እንደገና ይሞክሩ።",
  "Sending the share kit is paused for now. The link and QR code are still on this page.":
    "የማጋሪያ ጥቅሉን መላክ ለጊዜው ቆሟል። ሊንኩና QR ኮዱ አሁንም በዚህ ገጽ ላይ አሉ።",
  "First orders from new buyers are paused for a short while. Please try again soon.":
    "የአዲስ ገዢዎች የመጀመሪያ ትዕዛዞች ለአጭር ጊዜ ቆመዋል። እባክዎ በቅርቡ እንደገና ይሞክሩ።",
  "Delivery is paused for now. Please choose pickup at the shop.": "ማድረስ ለጊዜው ቆሟል። እባክዎ ከሱቅ መውሰድን ይምረጡ።",
  "Adding new products is paused for now. You can still change the ones you have.":
    "አዲስ ምርት መጨመር ለጊዜው ቆሟል። ያሉዎትን አሁንም መቀየር ይችላሉ።",
  "Excel files are paused for now. The report on this page still works.":
    "የኤክሴል ፋይሎች ለጊዜው ቆመዋል። በዚህ ገጽ ላይ ያለው ሪፖርት አሁንም ይሠራል።",
  "Bot order alerts are paused.": "የቦት ትዕዛዝ ማሳወቂያዎች ቆመዋል።",
  "The Yene Store marketplace is closed for now. Each shop's own link still works.":
    "የየኔ ስቶር ገበያ ለጊዜው ተዘግቷል። የእያንዳንዱ ሱቅ ሊንክ አሁንም ይሠራል።",
  "Reviews are paused for now. Please try again later.": "ግምገማዎች ለጊዜው ቆመዋል። እባክዎ ቆይተው ይሞክሩ።",
  "Item alerts are paused for now. Your saved alerts are kept.":
    "የዕቃ ማሳወቂያዎች ለጊዜው ቆመዋል። ያስቀመጧቸው ማሳወቂያዎች ተጠብቀዋል።",
  "Following shops is paused for now. The shops you follow are kept.":
    "ሱቆችን መከተል ለጊዜው ቆሟል። የሚከተሏቸው ሱቆች ተጠብቀዋል።",
  "The verified badge is paused for now.": "የተረጋገጠ ምልክቱ ለጊዜው ቆሟል።",
  "Ads are paused for now. Ads already running get back the days they miss.":
    "ማስታወቂያዎች ለጊዜው ቆመዋል። እየታዩ የነበሩት ያለፏቸውን ቀናት መልሰው ያገኛሉ።",
  "For you is paused for now. Popular items are shown instead.": "“ለእርስዎ” ለጊዜው ቆሟል። በምትኩ ተወዳጅ ዕቃዎች ይታያሉ።",
  // Ads (ads.png).
  "Too many shares in a short time. Please wait.": "በአጭር ጊዜ ውስጥ ብዙ ጊዜ አጋርተዋል። እባክዎ ይጠብቁ።",
  "Sharing a card isn't available right now.": "ካርድ ማጋራት አሁን አይቻልም።",
  "Use 0 (not offered) or at least 10 birr.": "0 (አይቀርብም) ወይም ቢያንስ 10 ብር ይጠቀሙ።",
  "Ads aren't showing right now, so new ads can't be sent. Please try again later.":
    "ማስታወቂያዎች አሁን አይታዩም፤ ስለዚህ አዲስ ማስታወቂያ መላክ አይቻልም። እባክዎ ቆይተው ይሞክሩ።",
  "Your shop already has an ad among new listings. Send another when it has ended.":
    "ሱቅዎ በአዲስ ዝርዝሮች ውስጥ ማስታወቂያ አለው። ሲያበቃ ሌላ ይላኩ።",
  "This length isn't offered now. Choose another and send again.":
    "ይህ የጊዜ ርዝመት አሁን አይቀርብም። ሌላ ይምረጡና እንደገና ይላኩ።",
  "Choose a start time from now on.": "ከአሁን በኋላ ያለ የመጀመሪያ ሰዓት ይምረጡ።",
  "Choose a length from 15 minutes to 90 days.": "ከ15 ደቂቃ እስከ 90 ቀን ያለ የጊዜ ርዝመት ይምረጡ።",
  "Each length can be offered once.": "እያንዳንዱ የጊዜ ርዝመት አንድ ጊዜ ብቻ ሊቀርብ ይችላል።",
  "A length shops can buy needs a price.": "ሱቆች ሊገዙት የሚችሉት የጊዜ ርዝመት ዋጋ ያስፈልገዋል።",
  "Choose 2 to 15 seconds.": "ከ2 እስከ 15 ሰከንድ ይምረጡ።",
  "Choose 2 to 30 seconds.": "ከ2 እስከ 30 ሰከንድ ይምረጡ።",
  "Choose 1 to 90 days ahead.": "ከ1 እስከ 90 ቀን ወደፊት ይምረጡ።",
  "Choose an amount of time up to 90 days.": "እስከ 90 ቀን ያለ የጊዜ መጠን ይምረጡ።",
  "Only a running or booked ad's time can change.": "ጊዜው ሊቀየር የሚችለው እየታየ ያለ ወይም የተያዘ ማስታወቂያ ብቻ ነው።",
  "Choose the new end.": "አዲሱን ማብቂያ ይምረጡ።",
  "This ad hasn't started yet. Stop it instead.": "ይህ ማስታወቂያ ገና አልጀመረም። በምትኩ ያቁሙት።",
  "The ad would end before it starts. Stop it instead.": "ማስታወቂያው ከመጀመሩ በፊት ያበቃል። በምትኩ ያቁሙት።",
  "That would end the ad in the past. Use End now.": "ይህ ማስታወቂያውን ባለፈ ጊዜ ያበቃዋል። «አሁን አብቃ»ን ይጠቀሙ።",
  "An ad can run at most 90 days in all.": "አንድ ማስታወቂያ በአጠቃላይ ቢበዛ 90 ቀን ሊታይ ይችላል።",
  "That's the end it already has.": "ይህ አሁን ያለው ማብቂያው ነው።",
  "Ads are switched off now. Change an ad's time when ads are back on, or stop it.":
    "ማስታወቂያዎች አሁን ጠፍተዋል። ማስታወቂያዎች ሲመለሱ የማስታወቂያውን ጊዜ ይቀይሩ፣ ወይም ያቁሙት።",
  "Ads are switched off now. Add the banner when ads are back on.":
    "ማስታወቂያዎች አሁን ጠፍተዋል። ማስታወቂያዎች ሲመለሱ ባነሩን ያክሉ።",
  "Ads are switched off now. Change the banner places when ads are back on.":
    "ማስታወቂያዎች አሁን ጠፍተዋል። ማስታወቂያዎች ሲመለሱ የባነር ቦታዎቹን ይቀይሩ።",
  "Ads are switched off now, so this ad's days would run unseen. Approve it when ads are back on.":
    "ማስታወቂያዎች አሁን ጠፍተዋል፤ የዚህ ማስታወቂያ ቀናት ሳይታይ ያልፋሉ። ማስታወቂያዎች ሲመለሱ ያጽድቁት።",
  "An ad payment is confirmed by approving the ad (Ads page).":
    "የማስታወቂያ ክፍያ የሚረጋገጠው ማስታወቂያውን በማጽደቅ ነው (የማስታወቂያዎች ገጽ)።",
  "An ad payment is handled on the ad (Ads page).": "የማስታወቂያ ክፍያ የሚስተናገደው በማስታወቂያው ላይ ነው (የማስታወቂያዎች ገጽ)።",
  Changed: "ተቀይሯል",
  "Ad not found.": "ማስታወቂያው አልተገኘም።",
  "Add the banner picture.": "የባነሩን ምስል ያክሉ።",
  "Choose 1 to 5 banners at a time.": "በአንድ ጊዜ ከ1 እስከ 5 ባነሮች ይምረጡ።",
  "Choose 1 to 5 words people search for.": "ሰዎች የሚፈልጉባቸውን ከ1 እስከ 5 ቃላት ይምረጡ።",
  "Choose 1 to 90 days.": "ከ1 እስከ 90 ቀን ይምረጡ።",
  "Choose 3, 7, 14 or 30 days.": "3፣ 7፣ 14 ወይም 30 ቀን ይምረጡ።",
  "Choose a product buyers can see.": "ገዢዎች ማየት የሚችሉትን ምርት ይምረጡ።",
  "Choose one ad in 3 to 20 cards.": "ከ3 እስከ 20 ካርዶች ውስጥ አንድ ማስታወቂያ ይምረጡ።",
  "Choose where the ad shows.": "ማስታወቂያው የሚታይበትን ቦታ ይምረጡ።",
  "The banner picture didn't arrive. Add it again.": "የባነሩ ምስል አልደረሰም። እንደገና ያክሉት።",
  "The shop has hidden this product. Reject the ad with the money sent back.":
    "ሱቁ ይህን ምርት ደብቆታል። ገንዘቡ እንዲመለስ አድርገው ማስታወቂያውን ውድቅ ያድርጉ።",
  "This ad isn't running.": "ይህ ማስታወቂያ እየታየ አይደለም።",
  "This ad place isn't open yet.": "ይህ የማስታወቂያ ቦታ ገና አልተከፈተም።",
  "This ad was already checked.": "ይህ ማስታወቂያ አስቀድሞ ተረጋግጧል።",
  "This ad's payment was already checked.": "የዚህ ማስታወቂያ ክፍያ አስቀድሞ ተረጋግጧል።",
  "This shop isn't open now. Reject the ad with the money sent back.":
    "ይህ ሱቅ አሁን ክፍት አይደለም። ገንዘቡ እንዲመለስ አድርገው ማስታወቂያውን ውድቅ ያድርጉ።",
  "Three ads are already waiting to be checked. Please wait for them.":
    "ሦስት ማስታወቂያዎች ለማረጋገጥ እየጠበቁ ነው። እባክዎ እስኪረጋገጡ ይጠብቁ።",
  "Too many ads in a short time. Please wait.": "በአጭር ጊዜ ውስጥ በጣም ብዙ ማስታወቂያዎች። እባክዎ ይጠብቁ።",
  "Type the agreed price in whole birr (0 if free).": "የተስማማችሁበትን ዋጋ በሙሉ ብር ያስገቡ (ነፃ ከሆነ 0)።",
  "Type the price in whole birr.": "ዋጋውን በሙሉ ብር ያስገቡ።",
  "Use a Telegram link (https://t.me/…), or leave it empty.":
    "የቴሌግራም ሊንክ (https://t.me/…) ይጠቀሙ፣ ወይም ባዶ ይተዉት።",
  "Use words of 2 to 30 letters or numbers.": "ከ2 እስከ 30 ፊደላት ወይም ቁጥሮች ያሏቸውን ቃላት ይጠቀሙ።",
  "Write a short reason.": "አጭር ምክንያት ይጻፉ።",
  "Your shop must be open to buyers to run an ad.": "ማስታወቂያ ለማሳየት ሱቅዎ ለገዢዎች ክፍት መሆን አለበት።",
  "That shop kind doesn't exist.": "ይህ የሱቅ ዓይነት የለም።",
  "Too many requests in a short time. Please wait.": "በአጭር ጊዜ ብዙ ጥያቄዎች ተልከዋል። እባክዎ ትንሽ ይጠብቁ።",
  "This item isn't on offer any more.": "ይህ ዕቃ ከአሁን በኋላ አይቀርብም።",
  "Bad filter.": "የተሳሳተ ማጣሪያ።",
  "Pick what you sell from the list.": "የሚሸጡትን ከዝርዝሩ ይምረጡ።",
  "This shop takes requests, not orders. Ask about the item instead.":
    "ይህ ሱቅ ትዕዛዝ ሳይሆን ጥያቄ ይቀበላል። ስለ ዕቃው ይጠይቁ።",
  "This shop isn't taking requests right now.": "ይህ ሱቅ አሁን ጥያቄ እየተቀበለ አይደለም።",
  "Add this item to your cart instead.": "ይልቁንስ ይህን ዕቃ ወደ ጋሪዎ ያክሉ።",
  "You already asked about this. The shop will contact you.": "ስለዚህ አስቀድመው ጠይቀዋል። ሱቁ ያገኝዎታል።",
  "That's a lot of requests for one day. Please try tomorrow.": "ለአንድ ቀን ብዙ ጥያቄዎች ናቸው። እባክዎ ነገ ይሞክሩ።",
  "Choose a day.": "ቀን ይምረጡ።",
  "Choose a day from today on.": "ከዛሬ ጀምሮ ያለ ቀን ይምረጡ።",
  "Choose a day within a year.": "በአንድ ዓመት ውስጥ ያለ ቀን ይምረጡ።",
  "The last day can't be before the first.": "የመጨረሻው ቀን ከመጀመሪያው በፊት መሆን አይችልም።",
  "Choose what the price is for.": "ዋጋው ለምን እንደሆነ ይምረጡ።",
  "Write the name.": "ስሙን ይጻፉ።",
  "Write the name in Amharic.": "ስሙን በአማርኛ ይጻፉ።",
  "Pick a picture from the list.": "ከዝርዝሩ ስዕል ይምረጡ።",
  "Pick how buyers act.": "ገዢዎች እንዴት እንደሚገዙ ይምረጡ።",
  "Pick what a price is for.": "ዋጋ ለምን እንደሆነ ይምረጡ።",
  "Order-with-cart shops price per item.": "በጋሪ የሚያዝዙ ሱቆች በዕቃ ይሸጣሉ።",
  "Pick what a request asks for.": "ጥያቄው ምን እንደሚጠይቅ ይምረጡ።",
  "At most 2 options.": "ቢበዛ 2 አማራጮች።",
  "Every field needs a name in both languages.": "እያንዳንዱ መስክ በሁለቱም ቋንቋዎች ስም ያስፈልገዋል።",
  "A field is listed twice.": "አንድ መስክ ሁለት ጊዜ ተዘርዝሯል።",
  "Shops already use this kind, so how buyers act can't change.":
    "ሱቆች ይህን ዓይነት አስቀድመው ስለሚጠቀሙ ገዢዎች የሚገዙበት መንገድ ሊቀየር አይችልም።",
  Taken: "ተይዟል",
  // Sent from the error handler itself.
  "Request too large": "ጥያቄው በጣም ትልቅ ነው",
  "Something went wrong on our side. Please try again.": "በእኛ በኩል ችግር ተፈጥሯል። እባክዎ እንደገና ይሞክሩ።",
};

/** Messages with a number or a name in them. `$1`… are the parts kept as they are. */
const AM_PATTERNS: Array<[RegExp, string]> = [
  [/^Up to (\d+) words\.$/, "እስከ $1 ቃላት።"],
  ...MARKET_PATTERNS,
  [/^At most (\d+) days\.$/, "ቢበዛ $1 ቀናት።"],
  [
    /^This discount code is for orders of ([\d,]+) ETB or more\.$/,
    "ይህ የቅናሽ ኮድ ለ$1 ብር ወይም ከዚያ በላይ ለሆነ ትዕዛዝ ነው።",
  ],
  [/^Choose a day within (\d+) days\.$/, "በ$1 ቀናት ውስጥ ያለ ቀን ይምረጡ።"],
  [/^At most (\d+) fields\.$/, "ቢበዛ $1 መስኮች።"],
  [/^(Opening hours|Policies) can be up to ([\d,]+) characters\.$/, "LABEL:$1|እስከ $2 ፊደላት ሊሆን ይችላል።"],
  [
    /^A shop can have up to ([\d,]+) products\. Ask Yene Store if you need more\.$/,
    "አንድ ሱቅ እስከ $1 ምርቶች ሊኖሩት ይችላል። ተጨማሪ ካስፈለገዎ የየኔ ስቶርን ይጠይቁ።",
  ],
  [/^A team can have up to (\d+) people\.$/, "አንድ ቡድን እስከ $1 ሰዎች ሊኖሩት ይችላል።"],
  [/^At most (\d+) categories\.$/, "ቢበዛ $1 ምድቦች።"],
  [/^At most (\d+) values per option\.$/, "ለአንድ አማራጭ ቢበዛ $1 ዋጋዎች።"],
  [/^At most (\d+) photos\.$/, "ቢበዛ $1 ፎቶዎች።"],
  [/^At most (\d+) combinations per product\.$/, "ለአንድ ምርት ቢበዛ $1 ጥምረቶች።"],
  [/^At most (\d+) delivery areas\.$/, "ቢበዛ $1 የማድረሻ አካባቢዎች።"],
  [/^At most (\d+) different items per order\.$/, "በአንድ ትዕዛዝ ቢበዛ $1 የተለያዩ ዕቃዎች።"],
  [/^At most (\d+) lines\.$/, "ቢበዛ $1 መስመሮች።"],
  [/^At most (\d+) of one item\.$/, "ከአንድ ዕቃ ቢበዛ $1።"],
  [/^Check the fee for (.+)\.$/, "የ$1ን ክፍያ ያረጋግጡ።"],
  [
    /^Choose a date within (\d+) days\. For longer, leave the date empty\.$/,
    "በ$1 ቀናት ውስጥ ቀን ይምረጡ። ለረጅም ጊዜ ከሆነ ቀኑን ባዶ ይተዉት።",
  ],
  [/^Keep each line under (\d+) characters\.$/, "እያንዳንዱን መስመር ከ$1 ፊደላት በታች ያድርጉ።"],
  [/^Keep it under ([\d,]+) characters\.$/, "ከ$1 ፊደላት በታች ያድርጉት።"],
  [/^Pick at most (\d+) days\.$/, "ቢበዛ $1 ቀናት ይምረጡ።"],
  [/^The shop name needs (\d+) to (\d+) letters\.$/, "የሱቁ ስም ከ$1 እስከ $2 ፊደላት ያስፈልገዋል።"],
  [/^Use a number from ([\d.]+) to ([\d.]+)\.$/, "ከ$1 እስከ $2 ያለ ቁጥር ይጠቀሙ።"],
  [/^Welcome words can be up to (\d+) letters\.$/, "የእንኳን ደህና መጡ ቃላት እስከ $1 ፊደላት ሊሆኑ ይችላሉ።"],
  [/^Write 2 to (\d+) letters\.$/, "ከ2 እስከ $1 ፊደላት ይጻፉ።"],
  [/^Yene Store can have up to (\d+) staff\.$/, "የኔ ስቶር እስከ $1 ሠራተኞች ሊኖሩት ይችላል።"],
  [
    /^You already have (\d+) open orders at this shop\. Wait until one is delivered\.$/,
    "በዚህ ሱቅ አስቀድመው $1 ክፍት ትዕዛዞች አሉዎት። አንዱ እስኪደርስ ይጠብቁ።",
  ],
  [/^You can apply again from (.+)\.$/, "DATE:$1|ከ{date} ጀምሮ እንደገና ማመልከት ይችላሉ።"],
  [
    /^The price for this ad is now ETB ([\d,.]+)\. Check it and send again\.$/,
    "የዚህ ማስታወቂያ ዋጋ አሁን $1 ብር ነው። ያረጋግጡና እንደገና ይላኩ።",
  ],
  [/^The price is now ETB ([\d,.]+)\. Check it and send again\.$/, "ዋጋው አሁን $1 ብር ነው። ያረጋግጡና እንደገና ይላኩ።"],
  [
    /^The opening fee is now ETB ([\d,.]+)\. Check it and send again\.$/,
    "የመክፈቻ ክፍያው አሁን $1 ብር ነው። ያረጋግጡና እንደገና ይላኩ።",
  ],
  [/^Offer at most (\d+) lengths for a place\.$/, "ለአንድ ቦታ ቢበዛ $1 የጊዜ ርዝመቶችን ያቅርቡ።"],
  [/^Choose a start within the next (\d+) days\.$/, "በሚቀጥሉት $1 ቀናት ውስጥ የሚጀምርበትን ይምረጡ።"],
  [
    /^(\d+) banners are running or booked at the same time\. Lower the places when some of them have ended\.$/,
    "$1 ባነሮች በአንድ ጊዜ እየታዩ ወይም ተይዘው ነው። ቦታዎቹን ከፊሎቹ ሲያበቁ ይቀንሱ።",
  ],
  [
    /^Your shop already has "([^"]+)" at the top of search until (.+)\. Choose a start after that\.$/,
    'TIMES:2|ሱቅዎ "$1"ን እስከ {t2} በፍለጋ አናት ይዟል። ከዚያ በኋላ የሚጀምርበትን ይምረጡ።',
  ],
  [
    /^Another shop has "([^"]+)" at the top of search from (.+) until (.+)\. Choose other words or another time\.$/,
    'TIMES:2,3|ሌላ ሱቅ "$1"ን ከ{t2} እስከ {t3} በፍለጋ አናት ይዟል። ሌሎች ቃላት ወይም ሌላ ጊዜ ይምረጡ።',
  ],
  [
    /^Another ad has "([^"]+)" at the top of search from (.+) until (.+)\. Reject this one with the money sent back\.$/,
    'TIMES:2,3|ሌላ ማስታወቂያ "$1"ን ከ{t2} እስከ {t3} በፍለጋ አናት ይዟል። ገንዘቡ እንዲመለስ አድርገው ይህን ውድቅ ያድርጉ።',
  ],
  [
    /^Another ad has "([^"]+)" at the top of search from (.+) until (.+)\. Choose less time, or end another ad first\.$/,
    'TIMES:2,3|ሌላ ማስታወቂያ "$1"ን ከ{t2} እስከ {t3} በፍለጋ አናት ይዟል። ያነሰ ጊዜ ይምረጡ፣ ወይም መጀመሪያ ሌላ ማስታወቂያ ያብቁ።',
  ],
  [
    /^All (\d+) banner places are taken at (.+?) \((.*)\)\. Approve it when there is room, or reject it\.$/,
    "TIMES:2|ሁሉም $1 የባነር ቦታዎች {t2} ላይ ተይዘዋል ($3)። ቦታ ሲኖር ያጽድቁት፣ ወይም ውድቅ ያድርጉት።",
  ],
  [
    /^All (\d+) banner places are taken at (.+?)\. Choose another start\.$/,
    "TIMES:2|ሁሉም $1 የባነር ቦታዎች {t2} ላይ ተይዘዋል። ሌላ የሚጀምርበት ጊዜ ይምረጡ።",
  ],
  [
    /^All (\d+) banner places are taken at (.+?) \((.*)\)\. Add it when there is room\.$/,
    "TIMES:2|ሁሉም $1 የባነር ቦታዎች {t2} ላይ ተይዘዋል ($3)። ቦታ ሲኖር ይጨምሩት።",
  ],
  [
    /^All (\d+) banner places are taken at (.+?) \((.*)\)\. Choose less time, or end another ad first\.$/,
    "TIMES:2|ሁሉም $1 የባነር ቦታዎች {t2} ላይ ተይዘዋል ($3)። ያነሰ ጊዜ ይምረጡ፣ ወይም መጀመሪያ ሌላ ማስታወቂያ ያብቁ።",
  ],
  [/^You can have up to (\d+) alerts\. Delete one first\.$/, "እስከ $1 ማሳወቂያዎች ሊኖሩዎት ይችላሉ። መጀመሪያ አንዱን ይሰርዙ።"],
  [
    /^Your (.+) plan allows (\d+) people on the team\. Choose a bigger plan to add more\.$/,
    "የ$1 ዕቅድዎ በቡድኑ ውስጥ $2 ሰዎችን ይፈቅዳል። ተጨማሪ ለመጨመር ትልቅ ዕቅድ ይምረጡ።",
  ],
  [
    /^Your (.+) plan shows up to (\d+) products, and products deleted this month still count\. Hide one, or choose a bigger plan\.$/,
    "የ$1 ዕቅድዎ እስከ $2 ምርቶች ያሳያል፤ በዚህ ወር የተሰረዙ ምርቶችም ይቆጠራሉ። አንዱን ይደብቁ፣ ወይም ትልቅ ዕቅድ ይምረጡ።",
  ],
  [
    /^(Block|Invite|Item|Job|Message|Order|Report|Request|Shop|Product|Buyer|Payment|Plan|Review|Photo|Account) not found\.$/,
    "NOT_FOUND:$1",
  ],
];

const LABEL_AM: Record<string, string> = {
  "Opening hours": "የሥራ ሰዓቱ",
  Policies: "የሱቁ ደንቦች",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** An English date the server wrote ("Sat Jan 24 2027", "24 Jan 2027", …) in Amharic, or null. */
function amDate(text: string): string | null {
  const m =
    /\b(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* (\d{4})\b/.exec(text) ??
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* (\d{1,2}),? (\d{4})\b/.exec(text);
  if (!m) return null;
  const [day, mon, year] = /^\d/.test(m[1]!) ? [m[1]!, m[2]!, m[3]!] : [m[2]!, m[1]!, m[3]!];
  // The calendar day as written, at noon UTC, so no time zone can move it to another day.
  const at = new Date(Date.UTC(Number(year), MONTHS.indexOf(mon), Number(day), 12));
  return new Intl.DateTimeFormat("am-ET", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(at);
}

/** "Tue, 29 Dec 2026, 20:00" in Amharic: the day as amDate, the time as written (Addis time). */
function amMoment(text: string): string | null {
  const day = amDate(text);
  const time = /\b(\d{2}:\d{2})$/.exec(text.trim());
  return day && time ? `${day} ${time[1]}` : null;
}

const THING_AM: Record<string, string> = {
  Block: "እገዳው",
  Invite: "ግብዣው",
  Item: "ዕቃው",
  Job: "ሥራው",
  Message: "መልእክቱ",
  Order: "ትዕዛዙ",
  Report: "ሪፖርቱ",
  Request: "ጥያቄው",
  Shop: "ሱቁ",
  Product: "ምርቱ",
  Buyer: "ገዢው",
  Payment: "ክፍያው",
  Plan: "ዕቅዱ",
  Review: "ግምገማው",
  Photo: "ፎቶው",
  Account: "መለያው",
};

/** One message in the person's language; English when there is no translation. */
export function errorIn(lang: Lang, message: string): string {
  if (lang !== "am") return message;
  if (Object.hasOwn(AM, message)) return AM[message]!;
  for (const [re, out] of AM_PATTERNS) {
    const m = re.exec(message);
    if (!m) continue;
    if (out.startsWith("NOT_FOUND:")) return `${THING_AM[m[1]!] ?? m[1]} አልተገኘም።`;
    if (out.startsWith("LABEL:"))
      return `${LABEL_AM[m[1]!]} ${out.slice(out.indexOf("|") + 1).replace("$2", m[2]!)}`;
    if (out.startsWith("TIMES:")) {
      // "TIMES:2,3|…": those parts are a day and time ("Tue, 29 Dec 2026, 20:00"), written {t2}…
      // Any that can't be read keeps the whole message English.
      const parts = out.slice(6, out.indexOf("|")).split(",");
      let text = out.slice(out.indexOf("|") + 1);
      for (const n of parts) {
        const at = amMoment(m[Number(n)] ?? "");
        if (!at) return message;
        text = text.replace(`{t${n}}`, at);
      }
      return text.replace(/\$(\d)/g, (_, i: string) => m[Number(i)] ?? "");
    }
    if (out.startsWith("DATE:")) {
      // "DATE:$n|…": part n is the date. A date that can't be read stays English: better than
      // half a sentence in each language. Other parts ($1…) are kept as they are.
      const date = amDate(m[Number(out.slice(6, 7))] ?? "");
      if (!date) return message;
      return out
        .slice(out.indexOf("|") + 1)
        .replace("{date}", date)
        .replace(/\$(\d)/g, (_, i: string) => m[Number(i)] ?? "");
    }
    return out.replace(/\$(\d)/g, (_, i: string) => m[Number(i)] ?? "");
  }
  return message;
}

/** The field messages too (only plain text values; anything else is kept as it is). */
export function fieldsIn(lang: Lang, fields: Record<string, unknown> | undefined) {
  if (!fields || lang !== "am") return fields;
  return Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [k, typeof v === "string" ? errorIn(lang, v) : v]),
  );
}

/** For the tests: every fixed message has an Amharic line. */
Object.assign(AM, MARKET_AM);
export const AM_MESSAGES = AM;
