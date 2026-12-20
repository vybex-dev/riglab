// Single source of truth for the loading screen markup shared across tool routes.

export function bootMarkup(): string {
  return `<div class="boot" id="boot">
      <div
        class="boot-in"
        id="bootBar"
        role="progressbar"
        aria-label="Loading riglab"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-valuenow="0"
      >
        <div class="boot-top" aria-hidden="true">
          <span class="boot-logo"
            ><img src="logo-wordmark.svg" alt="" width="230" height="81" /><i class="boot-dot"></i
          ></span>
          <p>1.2 m humanoid<br />runs in your browser</p>
        </div>

        <svg class="boot-course" viewBox="0 0 640 232" aria-hidden="true">
          <path class="b-fill" d="M16 180H136V173H152V166H168V159H184V152H200V145H216L316 125L326 122L336 127L346 121L356 128L366 123L376 129L386 122L396 127L406 121L416 125L430 116L438 118L454 100L462 103L480 86L490 90L508 74L520 78L538 66L546 68L560 60H596V192H16Z" />
          <path class="b-ahead" id="bootGround" d="M16 180H136V173H152V166H168V159H184V152H200V145H216L316 125L326 122L336 127L346 121L356 128L366 123L376 129L386 122L396 127L406 121L416 125L430 116L438 118L454 100L462 103L480 86L490 90L508 74L520 78L538 66L546 68L560 60H596" />
          <path class="b-trail" id="bootTrail" d="M16 180H136V173H152V166H168V159H184V152H200V145H216L316 125L326 122L336 127L346 121L356 128L366 123L376 129L386 122L396 127L406 121L416 125L430 116L438 118L454 100L462 103L480 86L490 90L508 74L520 78L538 66L546 68L560 60H596" style="stroke-dasharray: 2000; stroke-dashoffset: 2000" />

          <path class="b-ruler" d="M16 202H596" />
          <path class="b-ticks" d="M16 202H596" />
          <path class="b-edge" d="M16 196V208M136 196V208M216 196V208M316 196V208M416 196V208M596 196V208" />
          <text class="b-sec" x="76" y="226" text-anchor="middle">FLAT</text>
          <text class="b-sec" x="176" y="226" text-anchor="middle">STAIRS</text>
          <text class="b-sec" x="266" y="226" text-anchor="middle">SLOPE</text>
          <text class="b-sec" x="366" y="226" text-anchor="middle">ROUGH</text>
          <text class="b-sec" x="506" y="226" text-anchor="middle">MOUNTAIN</text>

          <path class="b-pole" d="M592 60V32" />
          <path class="b-flag" d="M592 32L608 37.5L592 43Z" />

          <g class="b-bot" id="bootBot" transform="translate(22 160)">
            <g class="b-back">
              <g id="bootLegB"><line x1="0" y1="0" x2="0" y2="10" /><g id="bootKneeB" transform="translate(0 10)"><line x1="0" y1="0" x2="0" y2="10" /><path d="M0 10H3.4" /></g></g>
            </g>
            <g id="bootTorso">
              <g class="b-back"><g id="bootArmB" transform="translate(0 -11)"><line x1="0" y1="0" x2="0" y2="5.5" /><g id="bootElbowB" transform="translate(0 5.5)"><line x1="0" y1="0" x2="0" y2="5.5" /></g></g></g>
              <line class="b-body" x1="0" y1="0" x2="0" y2="-12" />
              <circle class="b-head" cx="0" cy="-18.6" r="4.6" />
              <g id="bootArmA" transform="translate(0 -11)"><line x1="0" y1="0" x2="0" y2="5.5" /><g id="bootElbowA" transform="translate(0 5.5)"><line x1="0" y1="0" x2="0" y2="5.5" /></g></g>
            </g>
            <g id="bootLegA"><line x1="0" y1="0" x2="0" y2="10" /><g id="bootKneeA" transform="translate(0 10)"><line x1="0" y1="0" x2="0" y2="10" /><path d="M0 10H3.4" /></g></g>
          </g>
        </svg>

        <p class="boot-stat">
          <span id="bootStep">Loading robot</span><span id="bootPct">0%</span>
        </p>
        <ul class="boot-parts" aria-hidden="true">
          <li data-part="mujoco"><i></i>MuJoCo physics</li>
          <li data-part="ort"><i></i>ONNX Runtime</li>
          <li data-part="policy"><i></i>Policy model</li>
        </ul>
      </div>
    </div>`;
}
