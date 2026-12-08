The Korean model is Vosk small-ko-0.22 from Alpha Cephei, repackaged as a tar.gz archive. The browser decoder is vosk-browser 0.0.8 by Ciaran O'Reilly, with its embedded Vosk WebAssembly worker. Both are distributed under Apache License 2.0 (LICENSE.txt). Upstream notices are retained in the bundle and model.

The bundled worker uses an in-memory filesystem for the unpacked graph. The change from upstream is reproduced by scripts/prepare-vosk.cjs. The browser may cache the compressed model via HTTP.

- https://alphacephei.com/vosk/models
- https://github.com/ccoreilly/vosk-browser
