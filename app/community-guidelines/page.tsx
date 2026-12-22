import type { Metadata } from "next";
import Link from "next/link";
import { GUIDELINES_VERSION } from "@/lib/userUploads";

const APP_NAME = "Rayz Clip";
const CONTACT_EMAILS = ["yusraraaheel@gmail.com", "rashid7bilal@gmail.com"];

export const metadata: Metadata = {
  title: `Community Guidelines - ${APP_NAME}`,
  description: `What you may and may not upload to ${APP_NAME}, and how we review videos and reports.`,
};

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-24 border-t border-white/10 pt-6">
      <h2 className="text-xl font-semibold text-white">{title}</h2>
      <div className="mt-3 space-y-3 text-[15px] leading-relaxed text-zinc-300">{children}</div>
    </section>
  );
}

export default function CommunityGuidelinesPage() {
  const mail = CONTACT_EMAILS.map((e, i) => (
    <span key={e}>
      {i > 0 && " or "}
      <a href={`mailto:${e}`} className="text-violet-300 underline underline-offset-4 hover:text-violet-200">
        {e}
      </a>
    </span>
  ));
  return (
    <article className="mx-auto w-full max-w-3xl px-4 py-12 sm:px-6">
      <h1 className="text-3xl font-bold text-white sm:text-4xl">Community Guidelines</h1>
      <p className="mt-2 text-sm text-zinc-400">Version {GUIDELINES_VERSION}</p>
      <p className="mt-6 text-[15px] leading-relaxed text-zinc-300">
        {APP_NAME} lets creators upload their own short videos. These rules apply to every video, title and description you
        upload. By turning on creator uploads you confirm you are 18 or older and agree to follow them.
      </p>

      <div className="mt-10 space-y-10">
        <Section id="who" title="1. Who can upload">
          <ul className="list-disc space-y-1.5 pl-5">
            <li>You must be 18 or older and have linked a Google account in the app.</li>
            <li>Uploading is optional and off by default. You can turn it off at any time in Settings.</li>
            <li>
              When creator rewards are on, a video earns coins once, when it&apos;s approved and published. The app shows
              the current amounts. Coins aren&apos;t paid for videos that are rejected, and breaking these rules can cost
              you your creator access.
            </li>
          </ul>
        </Section>

        <Section id="not-allowed" title="2. Not allowed">
          <ul className="list-disc space-y-1.5 pl-5">
            <li>
              <strong className="text-white">Child sexual abuse and exploitation.</strong> Any content that sexualises,
              endangers or exploits children is strictly prohibited. We remove it, ban the account and report it to the
              National Center for Missing &amp; Exploited Children (NCMEC) or the relevant authorities.
            </li>
            <li>Nudity, sexual or sexually suggestive content.</li>
            <li>Violence, gore, cruelty to animals, or content that promotes self-harm.</li>
            <li>Harassment, bullying, threats, or sharing someone&apos;s private information.</li>
            <li>Hate speech or content that attacks people for who they are.</li>
            <li>Dangerous or illegal acts, weapons, drugs, or gambling promotion.</li>
            <li>Spam, scams, misleading content, or links that trick people.</li>
            <li>Videos you don&apos;t own or don&apos;t have the rights to upload (including movies, TV and music).</li>
            <li>Impersonating another person, creator or brand.</li>
          </ul>
        </Section>

        <Section id="review" title="3. How videos are reviewed">
          <p>
            Every upload is private until our team reviews it. Approved videos appear in the app with your creator name.
            If a video is rejected, you&apos;ll see the reason in the app.
          </p>
          <p>
            Breaking these rules adds a strike to your account. Three strikes pause uploading for 30 days. Serious
            violations, including anything involving children, lead to a permanent ban.
          </p>
        </Section>

        <Section id="report" title="4. Reporting and blocking">
          <p>
            Everyone can report a video or block a creator from the menu on any community video in the app. Reports are
            reviewed by our team, and videos that break these rules are taken down. Blocking hides all of that
            creator&apos;s videos for you.
          </p>
          <p>
            To report something urgent, such as content involving a child, or to send a copyright takedown request, email {mail}.
          </p>
        </Section>

        <Section id="privacy" title="5. Your videos and privacy">
          <p>
            You can delete your uploads in the app at any time. Deleting your account deletes your uploads. See our{" "}
            <Link href="/privacy" className="text-violet-300 underline underline-offset-4 hover:text-violet-200">
              Privacy Policy
            </Link>{" "}
            for details.
          </p>
        </Section>
      </div>
    </article>
  );
}
