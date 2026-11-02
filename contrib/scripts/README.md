# Old service units and setup scripts (retired)

`ffmpeg-capture.service` / `ffmpeg-playout.service` moved audio between a
sound card and the Icecast of the Liquidsoap stack (`../liquidsoap-stack`);
`studiobox.service` was the playout Pi's unit before `station/`; `setup.sh`
installed Docker and the audio packages. A box is set up with
`station/install.sh` now (roles studio, playout, recorder); these stay for
reference.
