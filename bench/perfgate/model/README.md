# model/grow.py: region growth, model-checked

An explicit-state model of kwemu's region growth along exits (`src/emu/jitcore.zig`: chainOut, `run`'s
noteExit, noteHot, install). It explores every reachable state (a few dozen) and checks, as TLC's AG EF would,
that from every reachable state the called block B can still join the loop's region R.

```sh
python3 bench/perfgate/model/grow.py            # the fixed protocol: "holds"
python3 bench/perfgate/model/grow.py entered    # run reports the slot it entered (x64/rv64 before 100a24b)
python3 bench/perfgate/model/grow.py cutclose   # a region cut to fit is closed for good (before 53a3280)
```

Each bug prints the shortest trace (a lasso) into the stuck state. For `entered` it is the measured ifjoin
state: a leave to `run` every iteration, noteExit returning early. Python 3, no dependencies.
