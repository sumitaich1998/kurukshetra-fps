import React from 'react';
import Layout from '@theme/Layout';
import Link from '@docusaurus/Link';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';

const FEATURES = [
  { emoji: '🗺️', title: '3 battlefields', text: 'Kurukshetra (the mythic field, with a 10× boss population), Mumbai (Marine Drive & the Taj) and SVNIT Surat (a campus siege) — all behind one shared world contract.' },
  { emoji: '⚔️', title: '6 divine weapons', text: 'Sharanga rifle (+ fire modes & charged Brahmastra), Sudarshana Chakra, Trishula, Gandiva, Agneyastra and the Vajra chain-lightning.' },
  { emoji: '✨', title: '6 abilities', text: 'Vayu Dash, Kavacha shield, Kala bullet-time, Bhumi Astra nova, Sanjivani heal, and the screen-clearing Pashupatastra ultimate.' },
  { emoji: '🦖', title: '3 factions + bosses', text: 'Dinosaurs, aliens and robots — each with elites, escalating bosses and multi-phase mini-bosses, plus ambient warrior hordes.' },
  { emoji: '📈', title: 'Roguelite meta', text: 'Account levels, the Punya economy, a 14-perk shop and 22 achievements, across 4 difficulties × 4 game modes.' },
  { emoji: '🥽', title: 'VR, MR & Desktop', text: 'One Three.js engine ships on Android/Web, Meta Quest 3 (VR + passthrough Mixed Reality) and Desktop (Chrome + a macOS app).' },
];

const MAPS = [
  { emoji: '⚔️', title: 'Kurukshetra', note: 'The mythic battlefield — Dinosaur Yuddha. Fields a 10× boss population.' },
  { emoji: '🌊', title: 'Mumbai', note: 'Marine Drive & the Taj — defend the city by the sea.' },
  { emoji: '🎓', title: 'SVNIT Surat', note: 'A campus siege across academic blocks, hostels and sports grounds.' },
];

// MAINTAINER: replace OWNER/REPO with your GitHub slug for the Star button.
const GITHUB_URL = 'https://github.com/OWNER/REPO';

export default function Home() {
  const { siteConfig } = useDocusaurusContext();

  return (
    <Layout title="Dinosaurs, aliens & robots across three battlefields" description={siteConfig.tagline}>
      <header className="kx-hero">
        {/* ░░░ LOGO PLACEHOLDER ░░░
            Add docs/screenshots/logo.png (square, transparent, ~400×400), then
            uncomment an <img> here pointing at it. */}
        <h1 className="kx-hero-title">⚔️ KURUKSHETRA FPS</h1>
        <p className="kx-hero-tagline">
          Fight dinosaurs, aliens &amp; robots across three battlefields.
        </p>
        <p className="kx-hero-sub">
          A Three.js first-person shooter where a lone divine warrior holds the line against
          unending waves of <strong>dinosaurs, aliens &amp; robots</strong> — across three
          hand-built worlds: Kurukshetra, Mumbai &amp; SVNIT Surat. Ships on Android/Web,
          Meta Quest&nbsp;3 (VR&nbsp;+&nbsp;MR) and Desktop (Chrome&nbsp;+&nbsp;macOS).
        </p>
        <div className="kx-cta">
          <Link className="button button--primary button--lg" to="/docs/intro">▶&nbsp; Play / Run it</Link>
          <Link className="button button--secondary button--lg" to="/docs/intro">📖&nbsp; Docs</Link>
          <Link className="button button--secondary button--lg" href={GITHUB_URL}>⭐&nbsp; Star on GitHub</Link>
        </div>
      </header>

      <main>
        <section className="kx-section">
          <div className="kx-hook">
            <h2>🔱 A gloriously over-the-top forgotten war</h2>
            <p>
              You are a lone divine warrior wielding mythic astras — the Sharanga, Sudarshana
              Chakra, Brahmastra and the screen-clearing Pashupatastra — against cross-era
              invaders: <strong>dinosaurs, aliens and robots</strong>. Chain kills for combo
              multipliers, clear waves to bank <strong>Punya</strong>, and spend it between
              waves on permanent perks.
            </p>
            <p className="kx-center">
              <Link className="button button--primary" to="/docs/GAMEPLAY">See the gameplay guide →</Link>
            </p>
          </div>
        </section>

        <section className="kx-section">
          <h2 className="kx-section-title">Features</h2>
          <p className="kx-section-subtitle">Built to be genuinely fun to play — and to fork.</p>
          <div className="kx-feature-grid">
            {FEATURES.map((f) => (
              <div className="kx-card" key={f.title}>
                <span className="kx-card-emoji">{f.emoji}</span>
                <div className="kx-card-title">{f.title}</div>
                <div className="kx-card-text">{f.text}</div>
              </div>
            ))}
          </div>
        </section>

        <section className="kx-section">
          <h2 className="kx-section-title">Three battlefields</h2>
          <p className="kx-section-subtitle">
            One shared world contract — every weapon, ability, enemy and wave works identically across them.
          </p>
          <div className="kx-feature-grid">
            {MAPS.map((m) => (
              <div className="kx-card" key={m.title}>
                <span className="kx-card-emoji">{m.emoji}</span>
                <div className="kx-card-title">{m.title}</div>
                <div className="kx-card-text">{m.note}</div>
              </div>
            ))}
          </div>
        </section>

        <section className="kx-section kx-center">
          <h2 className="kx-section-title">Ready to fight?</h2>
          <p className="kx-section-subtitle">Run it in two commands, then pick a battlefield.</p>
          <div className="kx-cta">
            <Link className="button button--primary button--lg" to="/docs/intro">🚀&nbsp; Get Started</Link>
            <Link className="button button--secondary button--lg" to="/docs/BUILD">🔨&nbsp; Build &amp; Deploy</Link>
            <Link className="button button--secondary button--lg" href={GITHUB_URL}>⭐&nbsp; Star this repo</Link>
          </div>
        </section>
      </main>
    </Layout>
  );
}
