import { createUniqueId, type ComponentProps } from "solid-js"

export function Wordmark(
  props: Pick<ComponentProps<"svg">, "class"> & { fade?: boolean; muted?: boolean; outline?: boolean },
) {
  const mask = createUniqueId()
  const maskGradient = createUniqueId()

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 234 42"
      fill="none"
      classList={{
        [props.class ?? ""]: !!props.class,
        "overflow-visible [&_path]:[vector-effect:non-scaling-stroke]": props.outline,
      }}
    >
      <g opacity={props.muted === false ? 1 : 0.6} class="[[data-color-scheme=dark]_&]:opacity-100">
        <g mask={props.fade === false ? undefined : `url(#${mask})`}>
          <g
            opacity={props.muted === false ? 1 : 0.16 * 0.7}
            fill={props.outline ? "none" : "currentColor"}
            stroke={props.outline ? "currentColor" : undefined}
            stroke-width={props.outline ? 1 : undefined}
          >
            <path pathLength={props.outline ? 1 : undefined} d="M13 0H19V6H13V0ZM13 12H19V42H1V30H7V36H13V12Z" />
            <path pathLength={props.outline ? 1 : undefined} d="M45 12H33V30H45V12ZM51 36H27V6H51V36Z" />
            <path pathLength={props.outline ? 1 : undefined} d="M59 0H65V30H71V36H59V0Z" />
            <path pathLength={props.outline ? 1 : undefined} d="M79 0H85V30H91V36H79V0Z" />
            <path pathLength={props.outline ? 1 : undefined} d="M99 0H105V6H99V0ZM99 12H105V36H99V12Z" />
            <path pathLength={props.outline ? 1 : undefined} d="M137 12H119V30H137V36H113V6H137V12Z" />
            <path pathLength={props.outline ? 1 : undefined} d="M163 12H151V30H163V12ZM169 36H145V6H169V36Z" />
            <path pathLength={props.outline ? 1 : undefined} d="M195 12H183V30H195V12ZM201 36H177V6H195V0H201V36Z" />
            <path
              pathLength={props.outline ? 1 : undefined}
              d="M215 12V18H227V12H215ZM233 24H215V30H233V36H209V6H233V24Z"
            />
          </g>
        </g>
      </g>
      <defs>
        <mask id={mask} style="mask-type:alpha" maskUnits="userSpaceOnUse" x="0" y="0" width="234" height="42">
          <rect width="234" height="42" fill={`url(#${maskGradient})`} />
        </mask>
        <linearGradient id={maskGradient} x1="117" y1="22" x2="117" y2="42" gradientUnits="userSpaceOnUse">
          <stop stop-color="white" stop-opacity="0.7" />
          <stop offset="1" stop-color="white" stop-opacity="0" />
        </linearGradient>
      </defs>
    </svg>
  )
}
