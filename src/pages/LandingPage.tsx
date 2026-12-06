import React from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  GitCompareArrows,
  History,
  Laptop,
  Layers,
  ShieldCheck,
} from 'lucide-react';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useContinuum } from '../stores/ContinuumContext';

const STATE_LAYERS = [
  {
    index: '01.',
    title: 'Application Data',
    detail: 'Structured notes, task lists, dashboard widgets, and operational briefs stay intact.',
  },
  {
    index: '02.',
    title: 'UI Context',
    detail: 'Selected tabs, active priority filters, sidebar collapse state, and exact scroll offsets.',
  },
  {
    index: '03.',
    title: 'Navigation State',
    detail: 'Active workspace route and section so reopening lands directly where you stopped.',
  },
  {
    index: '04.',
    title: 'Workflow Progress',
    detail: 'Current step, completed checkpoints, and pending actions across multi-stage processes.',
  },
  {
    index: '05.',
    title: 'Device Topology',
    detail: 'Registered laptops, tablets, and phones with last active session and handoff readiness.',
  },
  {
    index: '06.',
    title: 'Recovery History',
    detail: 'Versioned snapshots, state diffs, and automatic pre-restore safeguards.',
  },
];

const INNOVATIONS = [
  {
    title: 'Time-Travel Workspace',
    description:
      'Inspect previous workspace snapshots side by side against your current state and restore any version with an automatic pre-restore safety capture.',
    icon: History,
    span: 'lg:col-span-7',
    outcome: 'Non-destructive recovery',
  },
  {
    title: 'Smart Device Handoff',
    description:
      'Package active tabs, filters, workflow step, and scroll offset to pick up seamlessly on another registered device.',
    icon: Laptop,
    span: 'lg:col-span-5',
    outcome: 'Zero re-orientation',
  },
  {
    title: 'Recovery Intelligence',
    description:
      'See clearly what is saved, what remains unsynchronized locally, and which recovery checkpoints are available before closing a session.',
    icon: ShieldCheck,
    span: 'lg:col-span-5',
    outcome: 'Transparent durability',
  },
  {
    title: 'Conflict Explanation',
    description:
      'When two devices modify the same workspace offline, view exact field-level diffs per device and decide what to keep or merge without silent overwrites.',
    icon: GitCompareArrows,
    span: 'lg:col-span-7',
    outcome: 'No silent data loss',
  },
];

export const LandingPage: React.FC = () => {
  const { session } = useContinuum();
  useDocumentTitle('Cross-Device Workspace Recovery');

  return (
    <div className="min-h-screen bg-white text-slate-900">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-xs">
        <div className="mx-auto flex h-16 max-w-[1200px] items-center justify-between gap-8 px-6">
          {/* Zone 1: Single text wordmark */}
          <Link
            to="/"
            className="font-display text-lg font-extrabold tracking-tight text-navy-900 whitespace-nowrap shrink-0"
          >
            CONTINUUM
          </Link>

          {/* Zone 2: 4 clean single-line text nav links */}
          <nav
            aria-label="Landing sections"
            className="hidden items-center gap-7 text-sm font-medium text-slate-600 md:flex"
          >
            <a
              href="#continuity"
              className="hover:text-slate-900 hover:underline underline-offset-4 whitespace-nowrap shrink-0"
            >
              Continuity
            </a>
            <a
              href="#innovations"
              className="hover:text-slate-900 hover:underline underline-offset-4 whitespace-nowrap shrink-0"
            >
              Innovations
            </a>
            <a
              href="#architecture"
              className="hover:text-slate-900 hover:underline underline-offset-4 whitespace-nowrap shrink-0"
            >
              Architecture
            </a>
            <a
              href="#milestones"
              className="hover:text-slate-900 hover:underline underline-offset-4 whitespace-nowrap shrink-0"
            >
              Roadmap
            </a>
          </nav>

          {/* Zone 3: 1 primary CTA */}
          <div className="shrink-0">
            <Link
              to={session ? '/dashboard' : '/login'}
              className="inline-flex h-10 items-center justify-center rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 whitespace-nowrap shrink-0"
            >
              {session ? 'Open Dashboard' : 'Sign In'}
            </Link>
          </div>
        </div>
      </header>

      <main>
        {/* Hero Split Section */}
        <section className="border-b border-slate-200 bg-slate-50">
          <div className="mx-auto max-w-[1200px] px-6 py-16 lg:py-24">
            <div className="grid grid-cols-1 items-stretch gap-12 lg:grid-cols-12">
              <div className="flex flex-col justify-center lg:col-span-6">
                <p className="text-sm font-medium text-blue-700">
                  Offline-First Workspace Recovery · StateSync Web
                </p>
                <h1 className="mt-4 font-display text-4xl font-extrabold leading-[1.1] tracking-tight text-navy-900 sm:text-5xl">
                  Your workspace. Every device. Exactly where you left off.
                </h1>
                <p className="mt-5 max-w-xl text-base leading-relaxed text-slate-600">
                  CONTINUUM captures and reconstructs your working context—documents, task filters,
                  active tabs, scroll positions, and multi-step workflows—across browser crashes,
                  offline stretches, and device switches.
                </p>

                <div className="mt-8 flex flex-wrap items-center gap-4">
                  <Link
                    to={session ? '/dashboard' : '/login'}
                    className="inline-flex h-11 items-center gap-2 rounded-lg bg-blue-600 px-5 text-sm font-semibold text-white hover:bg-blue-700 whitespace-nowrap"
                  >
                    <span>{session ? 'Resume Workspace' : 'Launch Workspace Demo'}</span>
                    <ArrowRight className="h-4 w-4" aria-hidden />
                  </Link>
                  <Link
                    to="/register"
                    className="inline-flex h-11 items-center rounded-lg border border-slate-300 bg-white px-5 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap"
                  >
                    Create demo account
                  </Link>
                </div>

                <p className="mt-6 text-xs leading-relaxed text-slate-500">
                  Scoped strictly to your CONTINUUM workspaces—never claims to inspect or restore
                  arbitrary third-party browser tabs. Currently running Milestone 1 UI &amp; local
                  demo state.
                </p>
              </div>

              <div className="lg:col-span-6">
                <div className="h-full overflow-hidden rounded-2xl border border-slate-200 bg-slate-200">
                  <img
                    src="/src/assets/images/hero_workspace_continuity_1795929075748.jpg"
                    alt="Laptop, tablet, and smartphone arranged on a studio desk showing continuous workspace layouts"
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover"
                  />
                </div>
              </div>
            </div>

            {/* Full-width 4-column Architectural Scope Strip below hero split */}
            <dl className="mt-14 grid grid-cols-1 gap-6 border-t border-slate-200 pt-10 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <dt className="text-xs font-medium text-slate-500">Context Dimensions</dt>
                <dd className="mt-1 font-display text-2xl font-bold text-navy-900 tabular-nums">
                  6 State Layers
                </dd>
                <p className="mt-1 text-xs text-slate-600">
                  Data, UI, navigation, workflow, device, and recovery snapshots.
                </p>
              </div>
              <div>
                <dt className="text-xs font-medium text-slate-500">Sync Discipline</dt>
                <dd className="mt-1 font-display text-2xl font-bold text-navy-900">
                  Idempotent Ops
                </dd>
                <p className="mt-1 text-xs text-slate-600">
                  Unique operation IDs and explicit acknowledgements designed for M3–M5.
                </p>
              </div>
              <div>
                <dt className="text-xs font-medium text-slate-500">Conflict Safety</dt>
                <dd className="mt-1 font-display text-2xl font-bold text-navy-900">
                  Field-Level Diffs
                </dd>
                <p className="mt-1 text-xs text-slate-600">
                  Never silently overwrites concurrent edits across offline devices.
                </p>
              </div>
              <div>
                <dt className="text-xs font-medium text-slate-500">Restoration Guardrail</dt>
                <dd className="mt-1 font-display text-2xl font-bold text-navy-900">
                  Pre-Restore Snap
                </dd>
                <p className="mt-1 text-xs text-slate-600">
                  Every time-travel restore automatically preserves your current state first.
                </p>
              </div>
            </dl>
          </div>
        </section>

        {/* 6-Layer State Preservation Section */}
        <section id="continuity" className="mx-auto max-w-[1200px] px-6 py-20">
          <div className="max-w-2xl">
            <h2 className="font-display text-3xl font-bold tracking-tight text-navy-900">
              Six dimensions of working context preserved together
            </h2>
            <p className="mt-3 text-base leading-relaxed text-slate-600">
              Standard cloud apps save documents while dropping everything around them. CONTINUUM
              models workspace state as a unified, versioned graph.
            </p>
          </div>

          <div className="mt-12 grid grid-cols-1 gap-x-10 gap-y-8 md:grid-cols-2 lg:grid-cols-3">
            {STATE_LAYERS.map((layer) => (
              <div key={layer.index} className="border-t border-slate-200 pt-5">
                <p className="font-mono text-xs font-medium text-blue-700">{layer.index}</p>
                <h3 className="mt-2 font-display text-lg font-semibold text-navy-900">
                  {layer.title}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-600">{layer.detail}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Signature Innovations Asymmetric Bento Grid */}
        <section id="innovations" className="border-y border-slate-200 bg-slate-50 py-20">
          <div className="mx-auto max-w-[1200px] px-6">
            <div className="max-w-2xl">
              <h2 className="font-display text-3xl font-bold tracking-tight text-navy-900">
                Built around four recovery-first capabilities
              </h2>
              <p className="mt-3 text-base leading-relaxed text-slate-600">
                Explore interactive Milestone 1 previews of each module inside the application shell.
              </p>
            </div>

            <div className="mt-12 grid grid-cols-1 gap-5 lg:grid-cols-12">
              {INNOVATIONS.map((item) => {
                const Icon = item.icon;
                return (
                  <article
                    key={item.title}
                    className={`flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-7 ${item.span}`}
                  >
                    <div>
                      <div className="flex items-center justify-between">
                        <Icon className="h-5 w-5 text-blue-600" aria-hidden />
                        <span className="text-xs font-medium text-slate-500">{item.outcome}</span>
                      </div>
                      <h3 className="mt-5 font-display text-xl font-bold text-navy-900">
                        {item.title}
                      </h3>
                      <p className="mt-2.5 text-sm leading-relaxed text-slate-600">
                        {item.description}
                      </p>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </section>

        {/* Architecture & Milestone Evolution Section */}
        <section id="architecture" className="mx-auto max-w-[1200px] px-6 py-20">
          <div className="grid grid-cols-1 gap-12 lg:grid-cols-12">
            <div className="lg:col-span-5">
              <h2 className="font-display text-3xl font-bold tracking-tight text-navy-900">
                Modular foundation engineered to scale across 8 milestones
              </h2>
              <p className="mt-3 text-sm leading-relaxed text-slate-600">
                UI views, state stores, repository interfaces, sync envelopes, conflict diffs, and
                snapshot restoration are isolated into dedicated modules so persistence and cloud
                synchronization plug in cleanly without rewriting screens.
              </p>
              <div className="mt-6">
                <Link
                  to={session ? '/dashboard' : '/login'}
                  className="inline-flex h-10 items-center gap-2 rounded-lg bg-navy-900 px-4 text-sm font-medium text-white hover:bg-navy-800 whitespace-nowrap"
                >
                  <span>Explore Milestone 1 Workspace</span>
                  <ArrowRight className="h-4 w-4" aria-hidden />
                </Link>
              </div>
            </div>

            <div id="milestones" className="lg:col-span-7">
              <ol className="divide-y divide-slate-200 border-y border-slate-200">
                {[
                  {
                    step: 'M1',
                    status: 'Active now',
                    title: 'Responsive SaaS Shell, Routing, Auth Screens & Interactive Editor',
                    detail:
                      'All 11 views, validated forms, workspace CRUD, and live local demo state capture.',
                  },
                  {
                    step: 'M2–M3',
                    status: 'Next phases',
                    title: 'Zustand + Dexie IndexedDB Persistence, PWA & Offline Outbox',
                    detail:
                      'Durable browser-local storage, debounced context capture, and service worker shell caching.',
                  },
                  {
                    step: 'M4–M5',
                    status: 'Planned',
                    title: 'Cloud Database, Real Authentication & Idempotent Cross-Device Sync',
                    detail:
                      'Server-enforced ownership, operation acknowledgements, and multi-device push/pull.',
                  },
                  {
                    step: 'M6–M8',
                    status: 'Planned',
                    title: 'Live Conflict Engine, Full Time-Travel Recovery & Hardening',
                    detail:
                      'Automated non-conflicting field merge, verified restore audit logs, and security audit.',
                  },
                ].map((item) => (
                  <li key={item.step} className="grid grid-cols-1 gap-2 py-4 sm:grid-cols-12">
                    <div className="sm:col-span-3">
                      <span className="font-mono text-xs font-semibold text-navy-900">
                        {item.step}
                      </span>
                      <span className="mx-1.5 text-slate-300" aria-hidden>
                        ·
                      </span>
                      <span
                        className={`text-xs font-medium ${
                          item.status === 'Active now' ? 'text-emerald-700' : 'text-slate-500'
                        }`}
                      >
                        {item.status}
                      </span>
                    </div>
                    <div className="sm:col-span-9">
                      <h3 className="text-sm font-semibold text-slate-900">{item.title}</h3>
                      <p className="mt-1 text-xs leading-relaxed text-slate-600">{item.detail}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-[1200px] flex-col items-start justify-between gap-4 px-6 py-8 sm:flex-row sm:items-center">
          <div className="flex items-center gap-2 text-sm font-bold text-navy-900">
            <Layers className="h-4 w-4 text-blue-600" aria-hidden />
            <span>CONTINUUM</span>
            <span className="font-normal text-slate-400">·</span>
            <span className="font-normal text-xs text-slate-500">
              SNH-WD-01 StateSync Web · Milestone 1 Foundation
            </span>
          </div>
          <div className="flex items-center gap-6 text-xs font-medium text-slate-600">
            <Link to="/login" className="hover:text-slate-900">
              Sign in
            </Link>
            <Link to="/register" className="hover:text-slate-900">
              Register
            </Link>
            <a href="#architecture" className="hover:text-slate-900">
              Architecture
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
};
