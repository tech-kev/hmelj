// Everyday words missing from the 2016 word list behind dictionary-de. Without
// them "Homeoffice" or "App" gets underlined in half of all ordinary mails.
// Short on purpose: words a reader would be surprised to see marked, not a
// second dictionary. Everything else is what "Add to dictionary" is for.

/** Inflected and compounded like "Hotel": des Tablets, die Apps, App-Update. */
export const NOUNS = `
  Airfryer App Audit Azubi Backlog Banking Bike Bitcoin Booster Branch Briefing Burnout Captcha Carport
  Carsharing Cashback Chatbot Checkout Cloud Coach Coaching Commit Community Controlling Coworking Dashboard
  Deployment Emoji Event Fallback Feed Follower Freelancer Hashtag Headset Homeoffice Homeschooling Hoodie Hosting
  Hotfix Influencer Issue Kickoff Lead Livestream Lockdown Meetup Meme Messenger Newsfeed Onboarding Onlinebanking
  Passkey Phishing Photovoltaik Playlist Plugin Powerbank Recruiting Reel Release Repeater Repository Rollout
  Scan Scooter Screen Shopping Shuttle Smartwatch Snapshot Startup Stick Store Stream Tab Tablet Teaser Template
  Timeslot Tracking Trainee Username Voucher Wallbox Wallet Webcam Webhosting Webinar Webmailer Whiteboard
  Whitepaper Widget Workaround Workflow Workout
`;

/** Taken as they are. A lowercase entry covers the capitalised form too. */
export const WORDS = `
  moin servus ciao hi hey sorry ok okey jup nö ne nen nix nee hm hmm äh ähm haha easy mega
  streamen gestreamt mailen mailt deployen deployt posten gepostet liken gelikt skypen geskypt gezoomt gescannt
  runterladen runtergeladen hochzuladen ausgeloggt gendern gegendert canceln gecancelt checken gecheckt
  boostern geboostert upgedatet geupdatet remote klimaneutral glutenfrei zuhause rauf rüber untenstehend
  untenstehende untenstehenden obenstehend obenstehende obenstehenden obengenannte obengenannten Jänner
  MfG mfG zzt vllt evt uvm ggü eV mbH Bhf Pkt Stk Mo Di Mi Do Apr Str Hr exkl
  Corona Covid Sendungsverfolgung Kryptowährung Probeabo Jahresabo Feedbackgespräch Google Paypal WhatsApp
  Netflix Instagram Outlook Gmail iPhone iPad iPhones iPads GitHub
  Ali Amelie Ayşe Carl Clara Ella Fatma Finn Hanna Hannah Jana Jonas Jonathan Julian Kevin Klara Laura Lea Lena
  Leon Leonie Lina Luis Lukas Marco Marcus Mathias Mehmet Mia Mila Moritz Mustafa Niklas Philip Sara Sarah
  Sofie Stephanie Torsten
`;
