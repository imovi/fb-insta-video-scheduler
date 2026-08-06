# FB Reels Scheduler

একটা ফোল্ডার থেকে ১০০+ ভিডিও নিয়ে, প্রতিটার জন্য AI দিয়ে caption + hashtag বানিয়ে,
Facebook Page-এ **Reels হিসেবে schedule** করে দেয় — একবার আপলোড করলে বাকি কাজ
Facebook নিজেই করে, তোমার PC বন্ধ থাকলেও।

---

## কীভাবে কাজ করে

```
ফোল্ডার  →  Scan  →  Spec check (ffprobe)  →  AI caption  →  Slot হিসাব  →  Graph API upload
                          ↓                                                       ↓
                  খারাপ ফাইল লাল দাগ                              video_state = SCHEDULED
```

সবচেয়ে গুরুত্বপূর্ণ অংশ: আপলোডের সময় প্রতিটা Reel-এর সাথে `scheduled_publish_time`
পাঠানো হয়। মানে **একবার চালালেই** পরের কয়েক সপ্তাহের সব পোস্ট Facebook-এর কিউতে বসে যায় —
কোনো cron বা ২৪ ঘণ্টা চালু থাকা মেশিন লাগে না।

---

## এক-বারের সেটআপ

### ১. `.env` বানাও

```bash
cp .env.example .env
```

তারপর `.env` ফাইলটা খুলে ভ্যালুগুলো বসাও:

| Key | কোথায় পাবে |
|---|---|
| `FB_PAGE_ID` | তোমার Page → About → Page ID |
| `FB_PAGE_ACCESS_TOKEN` | নিচের ধাপগুলো দেখো |
| `ANTHROPIC_API_KEY` | console.anthropic.com → API Keys |

### ২. Facebook Page access token বের করা

এটাই সবচেয়ে ঝামেলার অংশ, কিন্তু একবারই করতে হয়।

1. [developers.facebook.com/apps](https://developers.facebook.com/apps) → **Create App** → type: **Business**
2. অ্যাপে **Facebook Login for Business** প্রোডাক্ট যোগ করো
3. [Graph API Explorer](https://developers.facebook.com/tools/explorer/) খোলো
   - উপরে তোমার অ্যাপ সিলেক্ট করো
   - **User Token** → **Add a Permission**-এ এগুলো টিক দাও:
     `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `publish_video`
   - Instagram-এও পোস্ট করতে চাইলে এখনই সাথে `instagram_basic` আর
     `instagram_content_publish`-ও টিক দিয়ে নাও — পরে দিতে গেলে পুরো ধাপটা
     আবার করতে হবে। ([বিস্তারিত](#instagram-এ-একই-reel-ঐচ্ছিক))
   - **Generate Access Token** → Facebook-এ লগইন করে Page-টা allow করো
4. পাওয়া টোকেনটা [Access Token Debugger](https://developers.facebook.com/tools/debug/accesstoken/)-এ
   পেস্ট করে **Extend Access Token** চাপো → এটা ৬০ দিনের long-lived user token
5. এই টোকেন দিয়ে Page token নাও:
   ```
   https://graph.facebook.com/v23.0/me/accounts?access_token=<LONG_LIVED_USER_TOKEN>
   ```
   রেসপন্সে তোমার Page-এর `id` আর `access_token` পাবে। ওই `access_token`-টাই
   `FB_PAGE_ACCESS_TOKEN`, আর `id`-টা `FB_PAGE_ID`।

> **টিপ:** long-lived user token থেকে নেওয়া Page token সাধারণত expire হয় না, কিন্তু
> user token invalid হলে এটাও মরে যায়। একদম নিশ্চিন্ত থাকতে চাইলে Business Manager-এ
> একটা **System User** বানিয়ে তার token নাও — ওটা কখনো expire হয় না।

### ৩. চালু করো

```bash
npm install
npm start
```

ব্রাউজারে `http://localhost:3000` খোলো।

---

## ব্যবহারের ধাপ

| ধাপ | কী হয় |
|---|---|
| **0. Facebook setup** | **Change token** দিয়ে Page ID + token বসাও, **Check Page & token** দিয়ে যাচাই করো |
| **1. Video folder** | **Pick files…** দিয়ে কোন ভিডিওগুলো নেবে বেছে নাও, বা **Add all** দিয়ে সব |
| **2. Schedule & style** | দিনে কয়টা, কোন সময়ে, কোন টাইমজোনে; sample caption আর hashtag pool |
| **3. Caption presets** | রেডিমেড caption সেট — AI key ছাড়াই কাজ চলে |
| **4. Check videos** | প্রতিটা ফাইল `ffprobe` দিয়ে পড়ে Reels spec মিলিয়ে দেখে |
| **4. Generate captions** | তোমার sample-এর ভয়েসে AI প্রতিটার জন্য আলাদা caption + hashtag লেখে |
| **4. Preview / Apply schedule** | কোন ভিডিও কবে কখন যাবে — আগে দেখে নিয়ে তারপর apply |
| **4. Upload & schedule** | Facebook-এ ৩-ধাপে আপলোড হয়ে `SCHEDULED` স্টেটে বসে যায় |
| **4. Post all now** | schedule বাদ দিয়ে সব রেডি ভিডিও **এখনই** লাইভ করে দেয় |
| **5. Queue** | পুরো তালিকা — caption edit, সময় বদল, sync, delete, পোস্ট লিংক |
| **6. Insights** | কোন reel কত views/likes পেল, আর কোন ঘণ্টায় post করলে ভালো চলে |

---

## Settings ট্যাব

সব সংযোগ আর মানুষজন এক জায়গায়, চারটে ভাগে:

| ভাগ | কী থাকে | না থাকলে কী হয় |
|---|---|---|
| **People** | কে ঢুকতে পারবে, কার কী role | super admin ছাড়া দেখা যায় না |
| **Facebook** | Page ID + access token, আর যাচাই | কিছুই post হবে না |
| **AI captions** | Anthropic API key | **Generate captions** বন্ধ থাকে — preset দিয়ে কাজ চলে |
| **Telegram** | bot token + chat id | backup আর notification যাবে না |

তিনটেই একই নিয়মে চলে: dashboard-এ যা save করা হয় সেটাই আগে, `.env` fallback,
আর secret কখনো পুরোটা ব্রাউজারে ফেরত আসে না — শুধু `sk-ant-obv…al-key (31 chars)`
এভাবে দেখায়। সবই `data/credentials.json`-এ জমা, যেটা gitignored আর permission `600`।

Editor role শুধু caption আর schedule বদলাতে পারে — token বা key-এর ধারে-কাছেও যায় না।
সীমানাগুলো তিনটে role দিয়ে সত্যিকারের request পাঠিয়ে যাচাই করা: editor publish,
token, AI key, bot, backup আর account — কিছুই ছুঁতে পারে না।

### Login-এ ভুল password

**৫ বার ভুল হলে ওই ঠিকানা ২০ মিনিটের জন্য আটকে যায়** — তখন সঠিক password দিলেও
ঢুকতে দেবে না। Super admin চাইলে **Settings → People**-এর নিচে গিয়ে সাথে সাথে
খুলে দিতে পারে।

| জিনিস | খেয়াল রাখবেন |
|---|---|
| তালা পড়ে **ঠিকানার** উপর, account-এর নয় | একই wifi-তে দুজন থাকলে একজনের ভুলে দুজনেই আটকাবে |
| শুধু **login** আটকায় | আগে থেকে খোলা session চলতে থাকে — এভাবেই আপনি unban বাটনে পৌঁছাবেন |
| কোথাও session নেই আর আটকে গেছেন? | মোবাইল ডেটা দিয়ে ঢুকুন, বা service restart করুন — restart-এ সব তালা খুলে যায় |

### Telegram-এর দুটো মান কীভাবে পাবেন

1. Telegram-এ `@BotFather`-কে `/newbot` পাঠান → token পাবেন
2. **নতুন bot-টাকে একটা message পাঠান** — bot নিজে থেকে কথা শুরু করতে পারে না,
   তাই এটা না করলে chat id কখনো কাজ করবে না
3. `https://api.telegram.org/bot<token>/getUpdates` খুলে `chat.id` কপি করুন

**Check** বাটন দুটো আলাদা করে যাচাই করে — token আসলে bot কিনা, আর ওই chat-এ
পৌঁছানো যায় কিনা — তাই কোনটা ভুল সেটা বোঝা যায়। **Send a test message** দিয়ে
সত্যিই ফোনে পৌঁছাচ্ছে কিনা দেখে নেওয়া যায়।

### প্রতি ঘণ্টার backup

Telegram বসানো হয়ে গেলে **প্রতি ঘণ্টায় দুটো ফাইল** ওই chat-এ চলে যাবে:

| ফাইল | কী থাকে | আকার |
|---|---|---|
| `reels-data-….tar.gz` | `data/queue.db`, config, credentials, thumbs, আর `.env` | ~1 MB |
| `reels-code-….tar.gz` | `server/`, `web/`, `deploy/`, package ফাইল | ~130 KB |

**দুটো আলাদা, একসাথে নয়** — নতুন VPS-এ আগে code দাঁড় করাতে হয়, তারপর data ঢালতে
হয়; দুটো আলাদা কাজ, আলাদা সময়ে। এক ফাইলে থাকলে অর্ধেক পেতেও পুরোটা খুলতে হতো।

**ভিডিও যাবে না** — কয়েকশো MB, Telegram bot ৫০ MB-র বেশি নেয়ও না, আর ভিডিও আবার
upload করা যায়। যা আর বানানো যাবে না শুধু সেটুকুই যাচ্ছে।

VPS মরে গেলে নতুন box-এ:

```bash
tar xzf reels-code-….tar.gz && tar xzf reels-data-….tar.gz && npm ci --omit=dev
```

Data archive-টা app-এর কাঠামো মেনেই বানানো, তাই দুটো খুললেই সব ঠিক জায়গায় বসে —
কিছু সরাতে হয় না। পুরো ধাপ [deploy/README.md](deploy/README.md)-এ।

> **সতর্কতা:** ওই chat যে পড়তে পারবে সে Page token-ও পড়তে পারবে — `credentials.json`
> ভেতরে আছে, নইলে restore অসম্পূর্ণ। তাই **নিজের সাথে চ্যাটে** পাঠান, গ্রুপে নয়।

**Switch off** করা যায়, আর **Send one now** দিয়ে এখনই একটা পাঠানো যায়।
Standby copy (`AUTOPILOT=off`) backup পাঠায় না — ওর queue পুরোনো।

### সতর্কতা

একই bot চারটে জিনিস জানায়:

| কখন | বার্তায় কী থাকে |
|---|---|
| ✅ Reel গেল | কোনটা গেল, Facebook লিংক, **আর পরেরটা কোনটা কখন** |
| ⚠️ Post ব্যর্থ | কারণ, আর কত নম্বর চেষ্টা (৩ বারের মধ্যে) |
| 🛑 Video বাদ পড়ল | ৩ বার ব্যর্থ, queue এগিয়ে গেছে — এটায় আপনাকে লাগবে |
| ⏳ Token শেষের পথে | ৭ দিন আগে থেকে, দিনে একবার |

**শুধু autopilot জানায়।** হাতে post করলে error তো স্ক্রিনেই দেখছেন, তার জন্য
আলাদা message শুধু বিরক্তি।

একই সমস্যা বারবার হলে দিনে একবারের বেশি বলবে না — যে সতর্কতা প্রতি ঘণ্টায় আসে
সেটা মানুষ পড়া বন্ধ করে দেয়, আর তখন আসল জরুরিটাও চোখ এড়িয়ে যায়।

> **আপনার এখনকার token-এর মেয়াদ নেই** — তাই ⏳ সতর্কতাটা কখনো বাজবে না। তবু
> কাজে লাগবে: token *বাতিল* হলে (Facebook password বদলালে, app-এর permission
> সরে গেলে) 🛑 বার্তাটা আসবে, কারণ ওটা মেয়াদের হিসাব নয়।

**Check the token now** বাটন দিয়ে যেকোনো সময় নিজে দেখে নিতে পারেন।

## Token বসানো ও বদলানো (Settings → Facebook)

`.env` ফাইল না খুলেও ড্যাশবোর্ড থেকে Page ID আর token বসানো যায় — **Change token**
বাটনে চাপো, পেস্ট করো, **Save & check** চাপো। সাথে সাথেই যাচাই চলে।

- ড্যাশবোর্ড থেকে দেওয়া token `data/credentials.json` এ জমা হয় (gitignored)
- ড্যাশবোর্ডের token সবসময় `.env` এর চেয়ে **অগ্রাধিকার** পায়, তাই নতুন token দিলেই পুরোনোটা বাদ
- **Forget saved token** চাপলে সেটা মুছে যায়, আবার `.env` এরটা কাজে লাগে
- token পুরোটা কখনো ব্রাউজারে ফেরত যায় না — শুধু `EAAMf9JTAV…9UBIZD (261 chars)` এভাবে দেখায়

---

## Setup check (ধাপ ০)

**Check Page & token** বাটন পাঁচটা জিনিস আলাদা আলাদা করে যাচাই করে, তাই কিছু ভুল
থাকলে ঠিক কোনটা ভুল সেটা দেখা যায়:

| চেক | কী দেখে |
|---|---|
| Credentials present | `.env` এ Page ID আর token আছে কিনা |
| Token can read the Page | টোকেন দিয়ে সত্যিই এই Page পড়া যায় কিনা |
| Page ID matches | `.env` এর ID আর টোকেনের Page এক কিনা |
| Token type / expiry | PAGE token কিনা, আর কবে expire করবে (বা "Never expires") |
| Required permissions | চারটা permission-এর কোনটা মিসিং |
| Reels endpoint | Reels API-তে আসলেই পৌঁছানো যাচ্ছে কিনা |

সবুজ ✓ = ঠিক আছে, হলুদ ! = খেয়াল রেখো, লাল ✕ = আপলোড করার আগে ঠিক করতে হবে।

---

## Caption presets (ধাপ ৩)

AI key ছাড়াই ১১টা রেডিমেড caption + hashtag সেট দেওয়া আছে — তোমার মূল টাইটেল
`LED Magnetic Hanging Night Light & Desk Lamp.` আর ট্যাগগুলোর ভিত্তিতে, প্রতিটায়
আলাদা হুক (unboxing, magnet, rechargeable, desk setup, gift, price, ইত্যাদি)।
**সব caption ইংরেজিতে** — AI-ও ইংরেজিতেই লিখবে (`Caption language` সেটিং)।

| বাটন | কাজ |
|---|---|
| **Apply to videos without a caption** | ড্রপডাউনের একটা preset সবগুলোতে বসায় |
| **Rotate all presets across the queue** | ১১টা preset ঘুরিয়ে ঘুরিয়ে বসায় — ১১৫টা ভিডিওতে একই caption যায় না |
| **+ New preset** | নিজের caption সেট যোগ করো |
| **Edit / Delete** | যেকোনো preset বদলাও বা মুছে দাও |

**কেন rotate জরুরি:** হুবহু একই caption বারবার দিলে Facebook spam ধরে reach কমিয়ে দেয়।

Preset গুলো AI-এরও কাজে লাগে — আলাদা style sample না দিলে AI এই preset গুলোর
ভয়েস নকল করে নতুন caption লেখে। আর Queue-র **Edit** ডায়ালগেও preset ড্রপডাউন আছে,
একটা ভিডিওর জন্য preset বসিয়ে তারপর হাতে টুইক করা যায়।

---

## Instant post

দুইভাবে এখনই পোস্ট করা যায়:

- **একটা ভিডিও** — Queue-তে ওই সারির **Post now** বাটন
- **সবগুলো একসাথে** — ধাপ ৩-এর **Post all now** বাটন

Instant post-এ schedule slot লাগে না; শুধু spec pass আর caption থাকলেই হবে।
দুই ক্ষেত্রেই confirm চাইবে, কারণ এটা সাথে সাথে লাইভ হয়ে যায়।

---

## Instagram-এ একই reel (ঐচ্ছিক)

একটা Page-এর সাথে যদি Instagram **Business বা Creator** account যুক্ত থাকে, তাহলে
প্রতিটা reel Facebook-এ যাওয়ার পরপরই সেই Instagram account-এও যেতে পারে — একই
ভিডিও, একই caption, **আলাদা কোনো token লাগে না**।

### চালু করা

1. **Settings → Facebook** — Page-এর সারিতে **Link Instagram** চাপো। ওটা Page-এর
   সাথে যুক্ত account নিজে খুঁজে বের করে বসিয়ে দেয়; ১৭ ডিজিটের IG id হাতে
   লিখতে হয় না। না পেলে বুঝতে হবে account-টা এখনো personal — Instagram app-এ
   Settings → Account type থেকে Business/Creator করে Page-এ যুক্ত করতে হবে।
2. **IG check** চাপো। এটাই বলবে token-টা আসলে publish করতে পারবে কিনা।
3. পারলে handle-এর নিচের **post every reel here too** টিকটা দাও।

### token-এ দুটো নতুন permission

আগের Page token প্রায় নিশ্চিতভাবে Instagram-এর আগে বানানো, তাই **IG check**-এ
প্রথমেই এটাই লাল হবে। [ধাপ ২](#২-facebook-page-access-token-বের-করা) আবার করো,
এবার এই দুটোও টিক দিয়ে:

`instagram_basic`, `instagram_content_publish`

> **নামের ফাঁদ।** App-এর "API setup with Facebook login" পাতায় লেখা থাকে
> `instagram_content_publishing` — ওটা Meta-র নিজের typo। Permissions and
> features টেবিলে আর `debug_token`-এর উত্তরে আসল নাম `instagram_content_publish`।

Meta ঐ পাতায় `business_management`-ও চায়। এই app যে call গুলো করে তার কোনোটাতেই
ওটা লাগে না, তাই IG check ওটাকে হলুদ warning দেখায়, লাল না — ঠিক যেভাবে Facebook
দিকে `publish_video`-কে দেখায়। permission-এর কারণে publish আটকালে তখন ওটা যোগ কোরো।

### যে দুটো জিনিস Instagram-এ নেই

| | Facebook | Instagram |
|---|---|---|
| **Schedule** | ভবিষ্যতের সময় দিলে Facebook নিজেই পোস্ট করে | **নেই।** slot-এর মুহূর্তে মেশিন জেগে থাকতেই হবে |
| **Delete** | API দিয়ে মুছে ফেলা যায় | **নেই।** app-এ ঢুকে হাতে মুছতে হবে |

Schedule-এর ব্যাপারটা এখানে বড় সমস্যা না, কারণ autopilot এমনিতেই slot এলে
তখনই আপলোড করে ([autopilot.js](server/autopilot.js)-এর উপরের নোট দেখো)। পার্থক্য
শুধু একটাই: **VPS বন্ধ থাকা অবস্থায় একটা slot মিস হলে সেটা পরে Facebook-এ যাবে,
Instagram-এ কখনোই যাবে না।**

### সীমা

| জিনিস | সীমা |
|---|---|
| দিনে পোস্ট | ২৪ ঘণ্টায় ১০০ (per account) — **IG check** কতগুলো বাকি দেখায় |
| Caption | ২২০০ অক্ষর |
| Hashtag | ৩০টা — বেশি দিলে শেষেরগুলো বাদ যায় |
| Link | Instagram-এ caption-এর link ক্লিক করা যায় না, তাই caption বড় হলে **link-টাই আগে বাদ পড়ে** |

caption বড় হলে কী যাবে সেটা আগেই দেখা যায় — Queue-র সারিতে **Instagram** বাটন।
ওটা শুধু পড়ে, কিছু পাঠায় না, তাই `AUTOPILOT=off` চলা কপিতেও কাজ করে।

### একটা reel ব্যর্থ হলে

Facebook চলে গেছে, Instagram যায়নি — এতে queue-র কিছুই আটকায় না। সারিতে লাল
লেখায় কারণটা দেখাবে, আর Telegram-এর "Posted" বার্তার সাথেই জুড়ে যাবে। তিনবার
ব্যর্থ হলে ওই ভিডিওর জন্য চেষ্টা থামে (`IG_GIVE_UP_AFTER`) — নাহলে
"delete after upload" চালু থাকলে ফাইলটা চিরকাল ডিস্কে আটকে থাকত।

---

## ফাইল বেছে নেওয়া (ধাপ ১)

**Pick files…** চাপলে ফোল্ডারের সব ভিডিওর তালিকা আসে — টিক দিয়ে যেগুলো চাও
সেগুলোই কিউতে ঢোকে। যেগুলো আগে থেকেই কিউতে আছে সেগুলো ধূসর হয়ে লক থাকে, তাই
দুইবার ঢোকার সুযোগ নেই। উপরে **All / None / Only new / First 10 / First 20**
শর্টকাট আছে।

পুরো ফোল্ডার একবারে নিতে চাইলে **Add all**।

---

## Queue-তে বহু ভিডিও একসাথে (ধাপ ৫)

প্রতিটা সারির বাঁয়ে চেকবক্স, আর উপরে একটা bulk bar:

| অংশ | কাজ |
|---|---|
| **All / None / Invert** | যা দেখা যাচ্ছে তার সব / কিছুই না / উল্টো |
| **First 10 / 20 / 50** | উপর থেকে গুনে ওই কয়টা |
| **Apply preset** | সিলেক্ট করাগুলোতে একটা preset বসায় |
| **Upload & schedule** | শুধু সিলেক্ট করাগুলো আপলোড হয় |
| **Post now** | শুধু সিলেক্ট করাগুলো এখনই লাইভ |
| **Delete** | সিলেক্ট করাগুলো একসাথে মুছে দেয় |

উপরের status ফিল্টারের সাথে মিলিয়ে ব্যবহার করা যায় — যেমন `Failed` ফিল্টার করে
**All** চেপে শুধু ব্যর্থগুলো আবার আপলোড।

Bulk delete-এ সিলেকশনে Facebook-এ থাকা reel থাকলে জিজ্ঞেস করবে সেগুলো
Facebook থেকেও মুছবে কিনা। কোনোটার Facebook delete ব্যর্থ হলে সেটা কিউতে
থেকে যায় আর আলাদা করে রিপোর্ট করে।

---

## পোস্ট করার পরে বদল করা

Queue-র প্রতিটা সারিতে চারটা কাজ:

| বাটন | কী করে |
|---|---|
| **Edit** | caption, hashtag আর publish time বদলাও। "Also apply on Facebook" টিক দিলে একই সাথে Facebook-এও যায় |
| **Post now** | এই ভিডিওটা এখনই লাইভ করে দেয় (এখনো আপলোড না হয়ে থাকলে) |
| **Sync** | লোকাল caption/সময়ের বদল ইতিমধ্যে আপলোড হওয়া reel-এ পাঠায় |
| **Delete** | দুই অপশন — Facebook থেকেও মুছবে, নাকি শুধু এই কিউ থেকে সরাবে |

**যা করা যায় না:** লাইভ হয়ে যাওয়া reel-এর publish time বদলানো — Facebook এটা
অ্যালাউ করে না। ওই ক্ষেত্রে UI নিজেই time ফিল্ড disable করে দেয়। Caption অবশ্য
লাইভ পোস্টেও বদলানো যায়।

**নিরাপত্তা:** Facebook থেকে delete ব্যর্থ হলে লোকাল রেকর্ড মুছে যায় না — তাই
"Facebook-এ আছে ভেবে বসে থাকা কিন্তু আসলে নেই" এমন অবস্থা হয় না।

Caption পছন্দ না হলে **Edit** দিয়ে হাতে বদলে নিতে পারো — আপলোডের আগে যতবার খুশি।

---

## Insights — কোন reel কেমন চলল

**Insights** ট্যাবে প্রতিটা লাইভ reel-এর views, likes আর comments সরাসরি Facebook
থেকে পড়ে দেখানো হয় — সবচেয়ে বেশি দেখা reel উপরে।

- **নিজে থেকেই** ৬ ঘণ্টা পরপর রিফ্রেশ হয়, আর **Read the numbers from Facebook**
  চাপলে তখনই।
- একবারে ৫০টা reel এক request-এ যায় (Graph batch API), তাই ১০০+ reel থাকলেও
  কয়েক সেকেন্ড।
- সংখ্যাগুলো Published ট্যাবেও একটা কলামে দেখা যায়।

> **যা এই token দিয়ে পাওয়া যায় না:** watch time আর reach — Facebook ওগুলো
> `read_insights` permission-এর পেছনে রাখে, যেটা সাধারণ Page token-এ থাকে না।
> Views/likes/comments-এর জন্য ওটা লাগে না। Token-এ `read_insights` যোগ করে
> Setup-এ আবার save করলে পরের রিফ্রেশেই watch time নিজে থেকে চলে আসবে।

## Best time to post

একই ট্যাবে নিচে — প্রতিটা reel **কোন ঘণ্টায় গিয়েছিল** সেই হিসেবে ভাগ করে দেখায়
কোন সময়টা আসলে ভালো চলে।

| জিনিস | কেন এভাবে |
|---|---|
| গড় নয়, **median** | একটা reel ভাইরাল হলে গড় সেই ঘণ্টাটাকে মিথ্যে জিতিয়ে দেয় |
| একই ঘণ্টায় **২টার কম** post হলে rank হয় না | একবারের ফল কিছুই প্রমাণ করে না — ওই সারি ম্লান দেখায় |
| মোট **৮টার কম** measured reel হলে কোনো suggestion দেয় না | তখন শুধু কাঁচা সংখ্যা দেখায়, আর স্পষ্ট বলে দেয় আর কয়টা লাগবে |
| আপনার নিজের slot গুলো হাইলাইট করা | তুলনাটা "এখন যা করছেন" তার সাথেই কাজের |

**Put these in the slot list** চাপলে suggested সময়গুলো Schedule ফর্মে বসে যায় —
কিন্তু **save হয় না**। পুরোনো সময়গুলো মুছে যায় না, শুধু off হয়ে থাকে, তাই ফিরে
যাওয়া যায়। রাখতে চাইলে **Save settings** চাপতে হবে।

## Cover frame বেছে নেওয়া

Queue বা Published-এ কোনো ছবিতে চাপলে player খোলে। সেখানে **Pick a cover frame…**
চাপলে ভিডিওর বিভিন্ন জায়গা থেকে ৮টা frame একসাথে দেখায় — পছন্দেরটায় চাপলেই সেটা
cover হয়ে যায়।

- Frame গুলো তখনই বানানো হয়, কোথাও জমা থাকে না — শুধু বেছে নেওয়াটাই সেভ হয়।
- একদম শুরু আর শেষের অংশ বাদ দিয়ে নেওয়া হয়: reel-এর প্রথম frame প্রায়ই কালো।
- আগের দুটো উপায়ও আছে — **Use this frame as the picture** (player যেখানে আছে
  সেই মুহূর্ত) আর **Upload a picture…** (নিজের ছবি, ফাইল মুছে যাওয়ার পরেও কাজ করে)।

## Reels spec (এর বাইরে গেলে Facebook নেবে না)

| জিনিস | দরকার |
|---|---|
| Aspect ratio | ~9:16 (vertical) |
| Resolution | কমপক্ষে 540×960 |
| Duration | ৩ – ৯০ সেকেন্ড |
| Format | MP4 / MOV |
| Size | সর্বোচ্চ ১ GB |

**Check videos** ধাপে যে ফাইল ফেল করে, সেটা কিউতে `invalid` হয়ে বসে থাকে আর কখনো
আপলোড হয় না — ১০০টা আপলোড করে ৪০টা ফেল হওয়ার ঝুঁকি নেই।

স্পেক বদলালে `server/validator.js`-এর `REELS_SPEC` অবজেক্টে ঠিক করে নাও।

---

## ফাইল স্ট্রাকচার

```
server/
  index.js       Express API + background job runner
  db.js          SQLite schema, queue helpers
  config.js      data/config.json load/save
  scanner.js     folder walk, serial parsing, duplicate hash
  validator.js   ffprobe probe + Reels spec check
  captioner.js   Claude API দিয়ে caption + hashtag
  credentials.js FB token, AI key, Telegram bot — data/credentials.json
  telegram.js    bot যাচাই, message আর file পাঠানো
  backup.js      ঘণ্টায় দুটো archive বানিয়ে Telegram-এ পাঠানো
  alerts.js      post, ব্যর্থতা আর token নিয়ে Telegram বার্তা
  scheduler.js   টাইমজোন-সহ slot হিসাব (luxon)
  fbReels.js     Graph API ৩-ধাপ Reels upload
  igReels.js     একই reel Instagram-এ (container → wait → publish)
  insights.js    views/likes পড়া + কোন ঘণ্টা ভালো চলে তার হিসাব
web/             dashboard (vanilla JS, no build step)
data/            queue.db + config.json  (gitignored)
```

---

## জানা সীমাবদ্ধতা

- **Facebook Page লাগবেই** — personal profile-এ API দিয়ে পোস্ট করা যায় না (২০১৮ থেকে বন্ধ)।
- Scheduled window আনুমানিক ১০ মিনিট থেকে ~৬ মাস। এর বাইরে পড়লে dashboard warning দেয়;
  তখন দিনে পোস্ট সংখ্যা বাড়াও বা ব্যাচে ভাগ করো।
- Caption generation-এর জন্য `ANTHROPIC_API_KEY` লাগে। কী না থাকলে Queue-তে হাতে
  caption লিখেও আপলোড করা যায়।
- একই caption বারবার দিলে Facebook reach কমায় — তাই প্রতিটার hashtag সেট আলাদা রাখা হয়।
- **Instagram-এ schedule নেই** — slot-এর মুহূর্তে মেশিন চালু না থাকলে ওই reel
  Instagram-এ যাবে না (Facebook-এ পরে ঠিকই যাবে)। **Instagram-এ delete-ও নেই** —
  একবার উঠলে app-এ ঢুকে হাতে নামাতে হবে। বিস্তারিত [উপরে](#instagram-এ-একই-reel-ঐচ্ছিক)।

## Status / Queue-র মানে

| Status | মানে |
|---|---|
| `new` | স্ক্যান হয়েছে, এখনো spec চেক হয়নি |
| `invalid` | Reels spec-এ ফেল — কখনো আপলোড হবে না |
| `ready` | spec ঠিক + caption আছে, schedule বাকি |
| `scheduled` | লোকাল slot বসানো হয়েছে, এখনো আপলোড হয়নি |
| `posted` | Facebook-এ আছে, নির্ধারিত সময়ের অপেক্ষায় |
| `published` | এখন লাইভ |
| `failed` | আপলোড ব্যর্থ — কারণ `error` কলামে |

Instagram-এর অবস্থা আলাদা কলামে (`ig_status`), কারণ একই ভিডিও এক জায়গায় লাইভ আর
আরেক জায়গায় ব্যর্থ হতে পারে — একটা status দিয়ে দুটো বলা যায় না। ওটা queue-র
ক্রমেও কিছু বদলায় না: Instagram একটা দ্বিতীয় গন্তব্য, দ্বিতীয় সারি নয়।

---

## যাচাই করা হয়েছে

আসল ফাইল দিয়ে চালিয়ে দেখা হয়েছে: scan, duplicate detection, ffprobe spec check
(১১৫টা আসল ভিডিও — ১১৪টা pass, ১টা ১১৯ সেকেন্ড বলে reject), folder pick-list
(১১৮টা ফাইল, ১১৫টা লক), selective scan (বেছে নেওয়া কয়টাই ঢোকে), bulk select
(All / None / Invert / First 10-20-50), bulk delete, schedule হিসাব (টাইমজোন +
skip-day সহ), preset rotate/apply/overwrite, preset add-edit-delete,
caption/hashtag/সময় edit, লোকাল delete, রিমোট delete ব্যর্থ হলে রেকর্ড টিকে থাকা,
লাইভ reel-এর সময় বদলের গার্ড, dashboard token save/priority/clear, setup checker,
আর credential error path।

**যা এখনো লাইভ চালানো হয়নি:** caption generation (`ANTHROPIC_API_KEY` নেই) আর
আসল Facebook upload (টোকেন expire করা ছিল)। টোকেন ঠিক করার পর প্রথমে **১টা
ভিডিও** দিয়ে Post now টেস্ট করে নিও, তারপর পুরো ব্যাচ।
