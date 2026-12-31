import type { Section, TocItem } from "../types";

function chapter(id: string, title: string, paragraphs: string[]): Section {
  const html = `<h2>${title}</h2>` + paragraphs.map((p) => `<p>${p}</p>`).join("");
  const doc = new DOMParser().parseFromString(html, "text/html");
  return {
    id,
    title,
    html,
    text: (doc.body?.textContent ?? "").replace(/\s+/g, " ").trim(),
  };
}

export const DEMO_NOVEL_SECTIONS: Section[] = [
  chapter("demo-novel-1", "Chapter One — The Mapmaker's Daughter", [
    "When the surveyors came to Lumenwick, they arrived with brass instruments, clean boots, and opinions about the river. Miren watched them from the harbour wall, where she was mending a net that had not needed mending for a week, and she decided at once that she disliked all three of them — the boots most of all.",
    "Her father had drawn maps of the valley for forty years, and every map he made carried the same quiet warning along the bottom edge, written in ink so pale that only the careful would read it: here the land is not finished. Miren had grown up believing this was a poet's flourish. She was seventeen before she understood it was instructions.",
    "\"You cannot promise the river will stay where you put it,\" her father used to say, pressing his thumb along the blue line of the course as if checking a pulse. \"A map is a promise you make to strangers. Break it gently, and only when the land insists.\"",
    "The surveyors unrolled their charts on the quay that evening. Their river ran straight as a ruled line through the marsh, and their bridge landed, with great confidence, in a field where no road had ever been. Miren looked at their map, then at the actual river, which curved away around the alder carr with the unhurried arrogance of something that has never once been asked for its opinion.",
    "\"That,\" she said to no one in particular, \"is going to be a problem.\"",
  ]),
  chapter("demo-novel-2", "Chapter Two — What the River Said", [
    "That night the river rose by a hand's breadth and took the surveyors' camp with it — not violently, but with the polite thoroughness of a guest who has decided to rearrange the furniture. Tents, tripods, and one extremely confident pair of boots were found at dawn distributed along the alder carr like offerings.",
    "Miren found the lead surveyor standing in the shallows at first light, holding his ruined chart above the water the way a man holds a letter he cannot bear to finish. \"It was here,\" he said. \"It was definitely—\" He stopped, because Miren's expression was doing something unkind.",
    "\"The river moves,\" she told him. \"It has always moved. My father has eleven maps of it, and they are all different, and they are all correct.\" She hesitated, then added the part that mattered: \"If you help me carry the instrument crates up the bank, I will show you the old channel. The one it actually uses when it rains.\"",
    "He helped. By noon they had the crates stacked on dry ground, and by evening he had stopped saying the word definitely. Miren noticed that his charts, once the water had taken the ruled lines off them, were actually quite beautiful — all soft washes and suggestions, as if the paper had decided to edit itself.",
    "She took one ruined chart home and spread it by the fire. In the margin, where the water had not reached, someone had written in pencil: <em>resurvey — river disagrees.</em> She laughed out loud, alone in the kitchen, and her father looked up from his tea with the expression of a man who has suspected all along that his daughter would be trouble.",
  ]),
  chapter("demo-novel-3", "Chapter Three — The Instruments of Tides", [
    "The tide-gauge came from the city in a crate of straw, and it was the most beautiful thing Miren had ever seen: a brass column taller than she was, engraved with numbers that went up and down in a pattern her father called <em>the handwriting of the moon</em>.",
    "\"It does not measure the river,\" her father explained, as the men from the quay lowered it into the harbour basin. \"It measures the river's <em>opinions</em>, twice a day, very precisely. Everything else is showing off.\"",
    "Miren kept the tide book. Every morning she walked the black iron gauge with a notebook and a stub of pencil, and every evening she recorded the reading again, and slowly — over weeks, then months — the numbers began to arrange themselves into weather. She could smell rain in the figures before she could see it in the sky. She learned that the river hurried before a storm the way a horse hurries before thunder, and relaxed, afterwards, with a long slow sigh that moved the harbour boats against their ropes.",
    "The surveyor — his name was Ansel, and he had confessed it three days after the flood, as if it were a small debt — began coming down to the basin at dusk to watch her take the evening reading. He never brought his charts. Miren pretended not to notice that he had stopped bringing his charts.",
    "\"You know,\" he said one October evening, \"the city will want the gauge figures every month.\"",
    "\"Then the city will get them,\" Miren said, \"written clearly, with the dates, and the weather, and notes when the river is being dramatic. If the city wants numbers without stories, the city can come and stand in the water itself.\"",
  ]),
  chapter("demo-novel-4", "Chapter Four — The Bridge That Wasn't", [
    "They built the bridge anyway, because cities prefer their promises made of timber and iron, and a bridge, unlike a river, can be inspected. But Ansel — stubborn Ansel, who had been promoted for his honesty in a way that embarrassed them both — sited it where the old channel ran, on the high ground, with a gentle curve that the engineers mocked until the spring floods took the straight road clean away and left the gentle bridge standing in the sun like a sentence that had turned out to be true.",
    "Miren walked across it the morning after the flood, and the whole valley rang faintly under her boots, and bells could be heard from the far side that had no business being audible. She put her hand on the rail and felt the structure humming — not with traffic, but with the stored patience of timber that has been asked to wait.",
    "Her father was waiting on the far bank with his paints, which he had not carried in years. \"For the map,\" he said, answering the question she hadn't asked. \"The new edition.\" He looked at the bridge, the river, the flooded marsh shining like a second sky. \"We will have to draw the land as it is finishing itself.\"",
    "\"That will take forever,\" Miren said.",
    "\"Yes,\" said her father, with enormous satisfaction. \"Isn't it splendid.\"",
  ]),
  chapter("demo-novel-5", "Chapter Five — Epilogue: The Promise", [
    "Years later, when Miren's own maps hung in the harbour office and her tide books filled a shelf of their own, travellers would sometimes ask why the valley maps were revised so often, and why each new edition carried, along the bottom edge in pale ink, the same quiet warning: <em>here the land is not finished</em>.",
    "She would smile the smile of a woman who has been asked this question by people standing in ankle-deep water, holding ruined charts above their heads. \"Because a map,\" she would say, \"is a promise you make to strangers. Ours is simply an honest one.\"",
    "And in the basin below the office, twice a day, the river rose and fell against the brass gauge — hurrying, sighing, disagreeing, agreeing — writing its handwriting for anyone patient enough to read it. The promise held. It still holds. The land goes on finishing itself, and the valley goes on watching, map by map, flood by flood, chapter by chapter, with love.",
  ]),
];

export const DEMO_NOVEL_TOC: TocItem[] = DEMO_NOVEL_SECTIONS.map((s, i) => ({
  id: `demo-toc-${i}`,
  label: s.title,
  sectionIndex: i,
  depth: 0,
}));

export const DEMO_GUIDE_SECTIONS: Section[] = [
  chapter("demo-guide-1", "Markdown Field Guide — Getting Started", [
    "Welcome to your personal reading studio. This demo book is a <strong>Markdown</strong> showcase: everything you are reading was written in plain text and rendered by the reader. Headings, emphasis, quotations and lists all survive the journey.",
    "The essentials worth remembering: wrap text in <em>asterisks</em> to italicise, double asterisks for <strong>bold</strong>, and backticks for `inline code`. A greater-than sign at the start of a line makes a blockquote, like the one below.",
    "\"A reader lives a thousand lives before he dies. The man who never reads lives only one.\" — a fine sentiment; your own highlights, added with a text selection, will be collected in the Annotations hub.",
  ]),
  chapter("demo-guide-2", "Reading Comfort — Themes, Warmth and Rulers", [
    "Open any book, then press the <strong>Aa</strong> button (or the <strong>T</strong> key) to cycle complete reading profiles: Paper, Sepia, Warm Night, OLED Black, Slate, Forest, Ocean, Solarized and High Contrast. Each profile is a full Moon+-style setup — colours, page tint, and a suggested warmth level.",
    "<strong>Warmth</strong> is the blue-light balance, from 0% (neutral) to 95% (deep amber for late-night chapters). <strong>Brightness</strong> dims the page without touching your screen settings. Both are remembered <em>per book</em>, along with font, size, line-height, margins and column width — exactly the way Moon+ Reader treats every title you own.",
    "The <strong>reading ruler</strong> draws a soft line across the page at an adjustable height, anchoring your eye line by line. The <strong>auto-scroll</strong> control drifts the page at a steady pace hands-free, and <strong>read-aloud</strong> uses your system's voices with adjustable speed — press TTS, then simply keep reading along.",
  ]),
  chapter("demo-guide-3", "Memory of Leftover — Position, Highlights and Notes", [
    "Close this book right now, mid-sentence, and reopen it later: you will land on the same paragraph, scrolled to the same line, with the same theme you left. Position is stored as a character offset inside the chapter plus a fraction, so it survives font-size changes and reflow — the memory of leftover, perfected.",
    "Select any passage while reading and a small toolbar appears: <strong>highlight</strong> it in five colours, attach a <strong>note</strong>, save a <strong>bookmark</strong>, copy it, or have it read aloud. Highlights are anchored to character offsets, so they survive reflow too, and they gather in the Annotations hub across your whole library.",
    "Everything lives locally — books, progress, notes and statistics — in your browser's IndexedDB while you preview, and in an on-disk SQLite database in the desktop build. No account, no server, no telemetry. Your library is yours.",
  ]),
];

export const DEMO_GUIDE_TOC: TocItem[] = DEMO_GUIDE_SECTIONS.map((s, i) => ({
  id: `demo-guide-toc-${i}`,
  label: s.title,
  sectionIndex: i,
  depth: 0,
}));
