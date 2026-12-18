// A self-contained illustration. The horizon follows the right edge as the
// workbench resizes, leaving the text area clear in either language.
export default function WelcomeLandscape() {
  return (
    <svg aria-hidden="true" viewBox="0 0 430 190" className="welcome-landscape" preserveAspectRatio="xMaxYMax meet">
      <circle cx="322" cy="83" r="56" fill="var(--wl-sun-halo-1)" opacity=".17" />
      <circle cx="322" cy="83" r="41" fill="var(--wl-sun-halo-2)" opacity=".28" />
      <circle cx="322" cy="83" r="29" fill="var(--wl-sun)" />
      <g stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" fill="none" opacity=".5">
        <path d="M358 42q5-2 8 2q1-5 7-7m-19 19q4-1 6 2q1-4 5-5m22 8q5-2 8 2q1-5 6-6" />
      </g>
      <path fill="var(--wl-ridge-light)" d="M10 190l92-54 20 3 65-38 12 3 32-14 24 8 31-17 32 18 12-3 18 7 35-22 13 1 34-18v126Z" />
      <path fill="var(--wl-ridge-mid)" d="M92 190l58-43 76-23 65-11 25-9 16 4 60-18 38-6v106Z" />
      <path fill="var(--wl-ridge-soft)" d="M26 190q55-29 99-36t86-24q21-9 49-4t76 21l94 19v24Z" />
      <path fill="var(--wl-water)" d="M116 190c31-15 85-17 136-27s-34-16-12-25c14-5 39-4 57-6-21 4-58 5-49 10s83 7 60 18-61 11-68 30Z" />
      <path fill="var(--wl-hill-near)" d="M219 190q41-7 78-23t68-31q35-13 65-35v89Z" />
      <path fill="var(--wl-hill-mid)" d="M0 190v-5q90-38 198-5l37 10Z" />
      <path fill="var(--wl-hill-deep)" d="M275 190q49-7 82-22t73-19v41Z" />
      {[[113,165,21],[126,166,31],[143,167,17],[316,168,19],[331,165,28],[347,161,17],[369,157,38],[385,155,52],[400,151,31],[415,151,63],[427,154,35]].map(([x, y, h]) => (
        <path key={x} transform={`translate(${x} ${y}) scale(${h / 40})`} fill={x < 300 ? 'var(--wl-hill-mid)' : 'var(--wl-hill-deep)'} d="M-1 1v-6h-10l6-9h-4l6-10h-3l6-16 6 16H3l6 10H5l6 9H1v6Z" />
      ))}
      <path d="M49 114c34-30 58 0 88-16 29-15 6-40-5-22-9 17 44 27 68-8" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeDasharray="4 6" />
      <path d="M183 47l78-23-30 58-16-17-13 7 1-14Z" fill="var(--wl-bird-1)" />
      <path d="M183 47l78-23-58 34Z" fill="var(--wl-bird-2)" />
      <path d="M203 58l58-34-48 38-11 10Z" fill="var(--wl-bird-3)" />
      <path d="M213 62l48-38-30 58Z" fill="var(--wl-bird-4)" />
    </svg>
  )
}
