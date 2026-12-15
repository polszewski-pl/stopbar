# Hook trajectories, version 1

Each JSON file contains a version and a nonempty list of traces. Each trace starts in a separate Git repository with one counted source edit. A step records an action, the expected hook response and the expected build and full-test flags, in that order. For example, `["status","allow","10"]` permits a status request after the build passed while tests remain unconfirmed.

The runner sends status, diff and commit requests to each adapter. Other steps use the same local setup for every adapter. Build and test results are synthetic client events with unique run IDs. Edits write a real fixture file. For a gate, `allow` refers to the request to start the command. A timeout then produces a separate post-event response with code 2 and outcome `UNKNOWN`. The test gate stays unconfirmed.

Each step checks its hook response, persistent gate state and the observed repository before and after the hook. An intentional fixture edit happens before the first observation. The observer reads file contents, modes, directories and symbolic links outside the root Git directory. It compares staged entries, Git refs and HEAD independently. Private Stopbar state and Git caches may change. The observations cannot detect transient writes, identify the writer or establish effects outside the fixture.

The adapter tests do not execute the requested shell commands or start agent clients. A separate Git test runs a real commit, checks the refusal and the repository, then verifies that a later successful commit contains the original staged tree. Three negative controls check that the observer detects separate file, index and ref changes. A later successful result cannot erase an earlier mismatch.

Run `npm run build` and `node --test tests/unit/golden-trajectories.test.ts tests/unit/observed-effects.test.ts` from the checkout. The full suite discovers both files automatically.
