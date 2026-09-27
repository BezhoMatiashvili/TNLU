export const metadata = {
  title: "Privacy Policy — TNLU Security",
};

export default function PrivacyPolicyPage() {
  return (
    // Edge to edge on phones: page padding plus card padding left a ~264px column on a 360px screen.
    <div className="min-h-dvh bg-background sm:px-4 sm:py-12">
      <div className="mx-auto max-w-2xl bg-surface p-5 sm:rounded-xl sm:border sm:border-border sm:p-8 sm:shadow-sm">
        <h1 className="mb-1 text-2xl font-semibold">Privacy Policy</h1>
        <p className="mb-8 text-sm text-foreground-muted">TNLU Security — last updated September 9, 2026</p>

        <Section title="Who we are">
          <p>
            TNLU Security (&quot;TNLU&quot;, &quot;we&quot;, &quot;us&quot;) sells home and business
            security cameras in Georgia and communicates with customers over Facebook Messenger,
            Instagram Direct, our website chat, and Facebook/Instagram ads and comments. Contact:{" "}
            <a className="text-accent underline" href="mailto:beji.matiashvili@gmail.com">
              beji.matiashvili@gmail.com
            </a>
            .
          </p>
        </Section>

        <Section title="What we collect">
          <ul className="list-disc space-y-1 pl-5">
            <li>Your name, Messenger/Instagram profile ID, and the content of messages you send us.</li>
            <li>Order details you give us to fulfil a purchase: phone number, delivery address, and product/quantity chosen.</li>
            <li>Comments you leave on our Facebook/Instagram posts, and which ad (if any) led to your message.</li>
            <li>Basic website chat messages, if you use the chat widget on our site instead of Messenger.</li>
          </ul>
        </Section>

        <Section title="How we use it">
          <ul className="list-disc space-y-1 pl-5">
            <li>To answer product questions, take orders, and arrange delivery.</li>
            <li>
              Some replies on Messenger, Instagram, and our website chat are generated automatically
              by an AI-assisted system using your conversation history, so we can answer quickly and
              accurately. A member of our team can review and take over any conversation.
            </li>
            <li>To measure which ads and posts lead to real customer conversations, so we can spend our ad budget effectively.</li>
            <li>We do not sell your personal data to third parties.</li>
          </ul>
        </Section>

        <Section title="Who we share it with">
          <ul className="list-disc space-y-1 pl-5">
            <li>Meta Platforms, Inc. — the platform Messenger/Instagram/ads run on.</li>
            <li>Our courier/delivery partners, limited to what is needed to deliver your order (name, phone, address).</li>
            <li>An AI language-model provider we use to draft chat replies. Message text may be sent to this provider to generate a response; it is not used to build an advertising profile of you.</li>
          </ul>
        </Section>

        <Section title="How long we keep it">
          <p>
            We keep conversation and order records for as long as needed for customer support,
            warranty, and accounting purposes, and delete or anonymize data on request (see below).
          </p>
        </Section>

        <Section title="Your rights">
          <p>
            You can ask us what data we hold about you, ask us to correct it, or ask us to delete
            it, by emailing{" "}
            <a className="text-accent underline" href="mailto:beji.matiashvili@gmail.com">
              beji.matiashvili@gmail.com
            </a>
            . You can also block or unfollow our Page at any time to stop future messages.
          </p>
        </Section>

        <hr className="my-8 border-border" />

        {/* The page is lang="en": without this, screen readers read the Georgian with an English voice. */}
        <div lang="ka">
          <h2 className="mb-1 text-xl font-semibold sm:text-lg">კონფიდენციალურობის პოლიტიკა</h2>
          <p className="mb-6 text-sm text-foreground-muted">განახლდა: 9 სექტემბერი, 2026</p>

          <div className="space-y-5 text-base leading-relaxed text-foreground sm:text-sm">
            <p>
              TNLU Security ყიდის უსაფრთხოების კამერებს საქართველოში და ესაუბრება მომხმარებლებს
              Facebook Messenger-ის, Instagram Direct-ის, საიტის ჩატისა და Facebook/Instagram-ის
              რეკლამებისა და კომენტარების საშუალებით. კონტაქტი:{" "}
              <a className="text-accent underline" href="mailto:beji.matiashvili@gmail.com">
                beji.matiashvili@gmail.com
              </a>
              .
            </p>
            <p>
              ჩვენ ვაგროვებთ თქვენს სახელს, Messenger/Instagram პროფილის იდენტიფიკატორს, შეტყობინებების
              ტექსტს, შეკვეთისთვის საჭირო მონაცემებს (ტელეფონი, მისამართი, პროდუქტი), და ინფორმაციას
              იმის შესახებ, თუ რომელმა რეკლამამ მოგიყვანათ ჩვენთან.
            </p>
            <p>
              ეს მონაცემები გამოიყენება პროდუქტის შესახებ კითხვებზე პასუხის გასაცემად, შეკვეთის
              გასაფორმებლად და მიწოდების ორგანიზებისთვის. ნაწილი პასუხებისა Messenger-ში, Instagram-სა
              და საიტის ჩატში გენერირდება ავტომატურად, AI-ს დახმარებით, თქვენი მიმოწერის ისტორიის
              გამოყენებით — ჩვენი გუნდის წევრს შეუძლია ნებისმიერ დროს ჩაერთოს საუბარში. თქვენს პირად
              მონაცემებს არავის არ ვყიდით.
            </p>
            <p>
              მონაცემებს ვუზიარებთ Meta Platforms, Inc.-ს (პლატფორმა, რომელზეც მუშაობს Messenger,
              Instagram და რეკლამები), ჩვენს საკურიერო პარტნიორებს (მხოლოდ მიწოდებისთვის საჭირო
              მოცულობით) და AI ენობრივი მოდელის პროვაიდერს, რომელსაც ვიყენებთ პასუხების
              გენერირებისთვის.
            </p>
            <p>
              თქვენ შეგიძლიათ ნებისმიერ დროს მოგვთხოვოთ, გითხრათ რა მონაცემები გვაქვს თქვენ შესახებ,
              შეასწოროთ ან წაშალოთ ისინი — მოგვწერეთ{" "}
              <a className="text-accent underline" href="mailto:beji.matiashvili@gmail.com">
                beji.matiashvili@gmail.com
              </a>
              -ზე. ასევე შეგიძლიათ ნებისმიერ დროს დაბლოკოთ ან გააუქმოთ გამოწერა ჩვენს გვერდზე.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  // 16px on phones: 14px is hard going for a long legal text. The heading steps up with it so it
  // stays level with the body, as on desktop.
  return (
    <div className="mb-6">
      <h2 className="mb-2 text-base font-semibold uppercase tracking-wide text-foreground-muted sm:text-sm">
        {title}
      </h2>
      <div className="space-y-2 text-base leading-relaxed text-foreground sm:text-sm">{children}</div>
    </div>
  );
}
