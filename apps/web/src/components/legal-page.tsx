export interface LegalSection {
  heading: string;
  paragraphs: string[];
  points?: string[];
}

export function LegalPage({
  title,
  updated,
  intro,
  sections,
}: {
  title: string;
  updated: string;
  intro: string;
  sections: LegalSection[];
}) {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-10 px-4 py-12 sm:px-6">
      <header className="flex flex-col gap-3">
        <p className="font-mono text-xs tracking-widest text-brand uppercase">Free public beta</p>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{title}</h1>
        <p className="text-xs text-muted-foreground">Last updated {updated}.</p>
        <p className="text-sm text-pretty text-muted-foreground">{intro}</p>
      </header>
      {sections.map((section) => (
        <section key={section.heading} className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold">{section.heading}</h2>
          {section.paragraphs.map((paragraph) => (
            <p key={paragraph} className="text-sm text-pretty text-foreground/90">
              {paragraph}
            </p>
          ))}
          {section.points ? (
            <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm text-foreground/90">
              {section.points.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
          ) : null}
        </section>
      ))}
    </div>
  );
}
