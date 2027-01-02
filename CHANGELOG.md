# Changelog

## [4.1.0](https://github.com/misospace/pr-reviewer-action/compare/source-v4.0.1...source-v4.1.0) (2027-01-02)


### Features

* **classification:** derive lower-cost reviewer eligibility ([#2036](https://github.com/misospace/pr-reviewer-action/issues/2036)) ([#2053](https://github.com/misospace/pr-reviewer-action/issues/2053)) ([c90b8c7](https://github.com/misospace/pr-reviewer-action/commit/c90b8c7470ba7210f5ff3361e35b87539913102a))
* **dashboard:** adopt shared Misospace UI styling ([#1977](https://github.com/misospace/pr-reviewer-action/issues/1977)) ([#2052](https://github.com/misospace/pr-reviewer-action/issues/2052)) ([57d22f4](https://github.com/misospace/pr-reviewer-action/commit/57d22f447d50a71748c4485854e4d19ba3ea0ca3))
* **helm:** update chart common (5.4.0 → 5.5.1) ([#2062](https://github.com/misospace/pr-reviewer-action/issues/2062)) ([0981ce1](https://github.com/misospace/pr-reviewer-action/commit/0981ce196c1c186d6f0e8e57bac2f997a3a16e69))
* opt-in dependency primary model for routine dependency updates ([#2037](https://github.com/misospace/pr-reviewer-action/issues/2037)) ([#2074](https://github.com/misospace/pr-reviewer-action/issues/2074)) ([ac73a72](https://github.com/misospace/pr-reviewer-action/commit/ac73a7204348d50148aa86ddb28042fd147aa230))
* **prompt:** add opt-in upgrade suggestions for dependency-update reviews ([#2055](https://github.com/misospace/pr-reviewer-action/issues/2055)) ([1705826](https://github.com/misospace/pr-reviewer-action/commit/1705826a0b4bcefdabe0802d986a6783e46886cd))


### Bug Fixes

* **controller:** make authorized same-head re-reviews run fresh reviews ([#2054](https://github.com/misospace/pr-reviewer-action/issues/2054)) ([a683504](https://github.com/misospace/pr-reviewer-action/commit/a6835040756ade32cd3744fd6dd88980673f08cc))
* **deps:** remove advisory-affected domutils chain from the docs site ([#2059](https://github.com/misospace/pr-reviewer-action/issues/2059)) ([5d8c7a5](https://github.com/misospace/pr-reviewer-action/commit/5d8c7a5dd3e13d289a3ad9629413b2c4619f7a5c)), refs [#2058](https://github.com/misospace/pr-reviewer-action/issues/2058)
* **deps:** update dependency astro (7.5.3 → 7.5.4) ([#2066](https://github.com/misospace/pr-reviewer-action/issues/2066)) ([0b1fae8](https://github.com/misospace/pr-reviewer-action/commit/0b1fae8e9ebadd96956cc9838c56cdc9daa089d8))
* **deps:** update dependency astro (7.5.4 → 7.5.5) ([#2067](https://github.com/misospace/pr-reviewer-action/issues/2067)) ([10b5fb9](https://github.com/misospace/pr-reviewer-action/commit/10b5fb9fa179087459377161bc29b01a5bb2a5a6))
* **deps:** update dependency astro (7.5.5 → 7.5.7) ([#2077](https://github.com/misospace/pr-reviewer-action/issues/2077)) ([6f97961](https://github.com/misospace/pr-reviewer-action/commit/6f97961cef635759962060a199fc470205cf7e67))
* **deps:** update dependency astro (7.5.7 → 7.5.8) ([#2078](https://github.com/misospace/pr-reviewer-action/issues/2078)) ([902b99b](https://github.com/misospace/pr-reviewer-action/commit/902b99bc000521f6715fcf8add6baf2e2cad87bb))
* **evals:** repoint dead PR 8004 provenance reference to live issue [#627](https://github.com/misospace/pr-reviewer-action/issues/627) ([#2061](https://github.com/misospace/pr-reviewer-action/issues/2061)) ([a790cb6](https://github.com/misospace/pr-reviewer-action/commit/a790cb6aabe1bda1c1069aadbb9a74fd2840cea7))
* **helm:** update chart common (5.5.1 → 5.5.2) ([#2064](https://github.com/misospace/pr-reviewer-action/issues/2064)) ([79bc890](https://github.com/misospace/pr-reviewer-action/commit/79bc8908886e2712e232821754dd51486be0c656))
* **prompt:** give actionable guidance for new and recurring blockers ([#2075](https://github.com/misospace/pr-reviewer-action/issues/2075)) ([91cf5b9](https://github.com/misospace/pr-reviewer-action/commit/91cf5b92223fc7ff87571caec7f59edf38be0722))
* **publish:** keep settled handoff within byte cap after supersession ([#2070](https://github.com/misospace/pr-reviewer-action/issues/2070)) ([#2076](https://github.com/misospace/pr-reviewer-action/issues/2076)) ([f17d299](https://github.com/misospace/pr-reviewer-action/commit/f17d299b4773c01888c2e10e8910a5e491f27231))
* **publish:** preserve carried prior blockers in review-handoff ([#2068](https://github.com/misospace/pr-reviewer-action/issues/2068)) ([#2069](https://github.com/misospace/pr-reviewer-action/issues/2069)) ([ee37c3a](https://github.com/misospace/pr-reviewer-action/commit/ee37c3a66cc5242f1feeb5325c83a4a04fcb4863))
* **review:** distinguish skills discovery infrastructure failure from deterministic skips ([#2072](https://github.com/misospace/pr-reviewer-action/issues/2072)) ([#2073](https://github.com/misospace/pr-reviewer-action/issues/2073)) ([81583c7](https://github.com/misospace/pr-reviewer-action/commit/81583c73109c43fa72647c458125334b92c0ad1b))
* **review:** restore standards file to the initial prompt ([#2051](https://github.com/misospace/pr-reviewer-action/issues/2051)) ([#2071](https://github.com/misospace/pr-reviewer-action/issues/2071)) ([7c569e5](https://github.com/misospace/pr-reviewer-action/commit/7c569e5ed3d7bec1cd95f9f6cbd6d7ca45bae251))


### Chores

* **container:** update image node (d1bc497 → a74d637) ([#2044](https://github.com/misospace/pr-reviewer-action/issues/2044)) ([578e91b](https://github.com/misospace/pr-reviewer-action/commit/578e91b4d565175ae594cd13e9e07722d2ceec21))
* **deps:** lock file maintenance ([#2063](https://github.com/misospace/pr-reviewer-action/issues/2063)) ([979aeb4](https://github.com/misospace/pr-reviewer-action/commit/979aeb4548634af03f9c2b5ec85ee42a223a5782))


### Documentation

* **ci-performance:** describe the current five-leaf CI shape ([#2047](https://github.com/misospace/pr-reviewer-action/issues/2047)) ([#2057](https://github.com/misospace/pr-reviewer-action/issues/2057)) ([597f0ed](https://github.com/misospace/pr-reviewer-action/commit/597f0ed056948d89e8c291b8c5df78d53944bdf5))
* **code-map:** drop deleted Python tooling from the code map ([#2046](https://github.com/misospace/pr-reviewer-action/issues/2046)) ([#2056](https://github.com/misospace/pr-reviewer-action/issues/2056)) ([c673097](https://github.com/misospace/pr-reviewer-action/commit/c673097d8dca511382ec575bb68dcd7c9f64ac1c))
* **evals:** validate repository retrieval before persistent indexing ([#741](https://github.com/misospace/pr-reviewer-action/issues/741)) ([#2050](https://github.com/misospace/pr-reviewer-action/issues/2050)) ([3da398c](https://github.com/misospace/pr-reviewer-action/commit/3da398c3117b0fd8e9e66b558c67fa87bffb0ad0))


### Refactors

* **outcomes:** share the event chronology ordering rule ([#2065](https://github.com/misospace/pr-reviewer-action/issues/2065)) ([a3b01c9](https://github.com/misospace/pr-reviewer-action/commit/a3b01c99f09abe925cd08fb47ac20c766ef59597))
* **platform:** share the tangled record-value guards (asRecord/str) ([#2048](https://github.com/misospace/pr-reviewer-action/issues/2048)) ([3e36ba1](https://github.com/misospace/pr-reviewer-action/commit/3e36ba11a504c5114b89841ac844f89cb5641310))
* **publish:** share handoff parsing and coercion helpers ([#2079](https://github.com/misospace/pr-reviewer-action/issues/2079)) ([f1a5c29](https://github.com/misospace/pr-reviewer-action/commit/f1a5c29ddf6af59cdcddf038cd3dfcc2ddb066ff))

## [4.0.1](https://github.com/misospace/pr-reviewer-action/compare/source-v4.0.0...source-v4.0.1) (2026-12-21)


### Bug Fixes

* **#1988:** settle the worker admission namespace before labeling and drop stale [#738](https://github.com/misospace/pr-reviewer-action/issues/738) claims ([#1992](https://github.com/misospace/pr-reviewer-action/issues/1992)) ([25da794](https://github.com/misospace/pr-reviewer-action/commit/25da794dc5761d0cdd2d3a15932b2d2c00e93f31))
* **acquisition:** give git children a non-secret PATH fallback ([#2035](https://github.com/misospace/pr-reviewer-action/issues/2035)) ([3de466d](https://github.com/misospace/pr-reviewer-action/commit/3de466d8070b2d8485c8f465d778581db5283a87))
* **deps:** remove advisory-affected css-what from the docs site ([#2017](https://github.com/misospace/pr-reviewer-action/issues/2017)) ([#2033](https://github.com/misospace/pr-reviewer-action/issues/2033)) ([3817941](https://github.com/misospace/pr-reviewer-action/commit/381794110817e92ac8a6a1bbea1c3ea613c77241))
* **deps:** update dependency astro (7.5.2 → 7.5.3) ([#2043](https://github.com/misospace/pr-reviewer-action/issues/2043)) ([b495c12](https://github.com/misospace/pr-reviewer-action/commit/b495c1217eceddb211c7d5582ecbc063f0ca4580))
* **executor:** carry the model profile's context window to the worker ([#1997](https://github.com/misospace/pr-reviewer-action/issues/1997)) ([#2029](https://github.com/misospace/pr-reviewer-action/issues/2029)) ([62b4dae](https://github.com/misospace/pr-reviewer-action/commit/62b4dae6eeaa4b64108c7c97c693f9ab703fbb40))
* **prompt:** collect findings after a blocker ([#2042](https://github.com/misospace/pr-reviewer-action/issues/2042)) ([89bea25](https://github.com/misospace/pr-reviewer-action/commit/89bea2586fa2ec0d3c59a063ac0c29d3b1e1adc3))


### Chores

* **deps:** lock file maintenance ([#2039](https://github.com/misospace/pr-reviewer-action/issues/2039)) ([48d06f6](https://github.com/misospace/pr-reviewer-action/commit/48d06f64ed9bbe2817ca8449ca6497fb60a854b2))


### Refactors

* remove dead exports left behind by the v4 cutover ([#2038](https://github.com/misospace/pr-reviewer-action/issues/2038)) ([f5c4ceb](https://github.com/misospace/pr-reviewer-action/commit/f5c4cebb47dd3215abb7cd6ea302c73871ebf0f5))

## [4.0.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.11.2...source-v4.0.0) (2026-12-19)


### ⚠ BREAKING CHANGES

* simplify review architecture for v4 ([#1994](https://github.com/misospace/pr-reviewer-action/issues/1994))

### Features

* **#1855:** resume interrupted native investigation from digest-verified checkpoints ([#1938](https://github.com/misospace/pr-reviewer-action/issues/1938)) ([571ebbd](https://github.com/misospace/pr-reviewer-action/commit/571ebbdf02f3c220bd039ae1b7e1fc47289d9f43))
* **#1911:** add configurable §13 source offer for modified deployments ([#1956](https://github.com/misospace/pr-reviewer-action/issues/1956)) ([c117781](https://github.com/misospace/pr-reviewer-action/commit/c1177819010735def1a70c3ba00863612c961551))
* add custom pod labels for network-policy opt-in ([#1964](https://github.com/misospace/pr-reviewer-action/issues/1964)) ([9ef607a](https://github.com/misospace/pr-reviewer-action/commit/9ef607ade878f48d0070043621d330804f6cb526))
* **agpl:** verify published artifacts before release ([#1913](https://github.com/misospace/pr-reviewer-action/issues/1913)) ([#1953](https://github.com/misospace/pr-reviewer-action/issues/1953)) ([5939246](https://github.com/misospace/pr-reviewer-action/commit/5939246ebae7ec7507a2f81b67bdc8cac699b7e5))
* **config:** add allowed-source-hosts-mode to append onto the shipped defaults ([#1933](https://github.com/misospace/pr-reviewer-action/issues/1933)) ([8eeb677](https://github.com/misospace/pr-reviewer-action/commit/8eeb677e2d9f3952c4ef5c80b06f717bee770bb9))
* **controller:** deliver review verdicts natively via review-delivery-mode ([#1941](https://github.com/misospace/pr-reviewer-action/issues/1941)) ([9d22187](https://github.com/misospace/pr-reviewer-action/commit/9d221874f696cfe1fc93d5a95042a8e7be3a32ae))
* **deps:** update dependency astro (7.4.14 → 7.5.0) ([#1969](https://github.com/misospace/pr-reviewer-action/issues/1969)) ([d7734eb](https://github.com/misospace/pr-reviewer-action/commit/d7734eb8c6d38c2aa99c1130b3df2fa7d4a3bc94))
* **deps:** update dependency typescript (7.0.2 → 7.1.2) ([#2010](https://github.com/misospace/pr-reviewer-action/issues/2010)) ([534834f](https://github.com/misospace/pr-reviewer-action/commit/534834fcd4695acc1fa4d8c1bae5181e8d4199b5))
* **deps:** update node.js (26.14.0 → v26.15.0) ([#1957](https://github.com/misospace/pr-reviewer-action/issues/1957)) ([f01657d](https://github.com/misospace/pr-reviewer-action/commit/f01657d4c11d420daaf37982cfb53d9571b38ae2))
* **helm:** update chart common (5.3.0 → 5.4.0) ([#1958](https://github.com/misospace/pr-reviewer-action/issues/1958)) ([5018b78](https://github.com/misospace/pr-reviewer-action/commit/5018b78449611ca3c8f63f0f5fbe30b44d1ed67c))
* **provenance:** bind published images and release tags to the exact source revision ([#1939](https://github.com/misospace/pr-reviewer-action/issues/1939)) ([18b98b2](https://github.com/misospace/pr-reviewer-action/commit/18b98b2b63876b752ec633e94adf1d770521c3d5))
* **review:** unify snapshot investigation ([#2022](https://github.com/misospace/pr-reviewer-action/issues/2022)) ([05fcdf9](https://github.com/misospace/pr-reviewer-action/commit/05fcdf92a1eb10e9a77b47f27e4b96674447d6e6))
* **tools:** compare mapping keys across refs ([#2009](https://github.com/misospace/pr-reviewer-action/issues/2009)) ([79e3812](https://github.com/misospace/pr-reviewer-action/commit/79e3812ce688f288b5797f7f36f32828e2002ec9))
* **tools:** page grep results and count by file ([#2012](https://github.com/misospace/pr-reviewer-action/issues/2012)) ([ab576d5](https://github.com/misospace/pr-reviewer-action/commit/ab576d5ee43d8523f6b50d301dcc82715d32f41d))


### Bug Fixes

* **#1892:** resolve dashboard client paths under the deployment prefix ([#1952](https://github.com/misospace/pr-reviewer-action/issues/1952)) ([9549145](https://github.com/misospace/pr-reviewer-action/commit/95491453834c3a46baa21967d026fd6761b91b84))
* **#1912:** restore third-party notices in every artifact family ([#1940](https://github.com/misospace/pr-reviewer-action/issues/1940)) ([e33482f](https://github.com/misospace/pr-reviewer-action/commit/e33482f299a74bb33133c36295fa9554374c8d0c))
* **#1930:** stop withholding approval on pending CI that no review question needs ([#1936](https://github.com/misospace/pr-reviewer-action/issues/1936)) ([9fe01a5](https://github.com/misospace/pr-reviewer-action/commit/9fe01a5ee56d37cb520bdc881505e07c63801001))
* **#1943:** acquire npm advisories deterministically for verified comparisons ([#1950](https://github.com/misospace/pr-reviewer-action/issues/1950)) ([a90dc6e](https://github.com/misospace/pr-reviewer-action/commit/a90dc6ea757da305d75458f77ad50502e5ebb759))
* **#1944:** delete the forced investigation-completion confirmation ([#1948](https://github.com/misospace/pr-reviewer-action/issues/1948)) ([12f2ba3](https://github.com/misospace/pr-reviewer-action/commit/12f2ba3437156c233d1fb90e9833eada560b37ee))
* **#1945:** compress the core system prompt and calibrate severity both ways ([#1949](https://github.com/misospace/pr-reviewer-action/issues/1949)) ([200ae09](https://github.com/misospace/pr-reviewer-action/commit/200ae09cf7b533c9a086ecda5f516b4d56645517))
* **#1946:** repair scheduled eval execution and report decision quality honestly ([#1951](https://github.com/misospace/pr-reviewer-action/issues/1951)) ([c3e6a78](https://github.com/misospace/pr-reviewer-action/commit/c3e6a78b5d230514c3bf464c76d9a3a28691eca1))
* **#1974:** settle prior findings and falsify acceptance criteria before approval ([#1976](https://github.com/misospace/pr-reviewer-action/issues/1976)) ([dcc2616](https://github.com/misospace/pr-reviewer-action/commit/dcc2616f3878c7a23a0b171f9c3adefd58e99b05))
* **admin:** report a mixed usage bucket as one cost provenance ([#1960](https://github.com/misospace/pr-reviewer-action/issues/1960)) ([#1975](https://github.com/misospace/pr-reviewer-action/issues/1975)) ([3b4e341](https://github.com/misospace/pr-reviewer-action/commit/3b4e341acbbd970067a4ad4aaf6c8140ad235fd0))
* **chart:** lowercase fullname-derived names to match the common library ([#1955](https://github.com/misospace/pr-reviewer-action/issues/1955)) ([2fb64d7](https://github.com/misospace/pr-reviewer-action/commit/2fb64d7540f7ce9b258f35a894a0e1e9dc7f626d))
* **ci:** keep awaited checks alive between polls ([#2020](https://github.com/misospace/pr-reviewer-action/issues/2020)) ([a7508c4](https://github.com/misospace/pr-reviewer-action/commit/a7508c4f9130219898b7a3c28773b05e916bf627))
* **config:** keep an empty allowed-source-hosts as deny-all ([#1935](https://github.com/misospace/pr-reviewer-action/issues/1935)) ([2e6e02f](https://github.com/misospace/pr-reviewer-action/commit/2e6e02fd151f21c3ea7dcc250762617451ed1221))
* **deps:** update dependency @types/node (26.6.11 → 26.6.12) ([#1968](https://github.com/misospace/pr-reviewer-action/issues/1968)) ([9a29ecb](https://github.com/misospace/pr-reviewer-action/commit/9a29ecb0ceff356ae1592305de7e3f2b87e59cde))
* **deps:** update dependency astro (7.5.0 → 7.5.1) ([#1980](https://github.com/misospace/pr-reviewer-action/issues/1980)) ([ffe99ba](https://github.com/misospace/pr-reviewer-action/commit/ffe99ba5791d00798711665f3f41994074511b82))
* **deps:** update dependency astro (7.5.1 → 7.5.2) ([#1995](https://github.com/misospace/pr-reviewer-action/issues/1995)) ([c4b2b09](https://github.com/misospace/pr-reviewer-action/commit/c4b2b09f40f4d14992934156e453fcc2b1f52cdb))
* **deps:** update node.js (26.15.0 → v26.15.1) ([#2003](https://github.com/misospace/pr-reviewer-action/issues/2003)) ([ccff501](https://github.com/misospace/pr-reviewer-action/commit/ccff501bbaa830a57ef597c32fcaef727657d57a))
* **loop:** stop tools at the review deadline ([#2018](https://github.com/misospace/pr-reviewer-action/issues/2018)) ([8345ac5](https://github.com/misospace/pr-reviewer-action/commit/8345ac5e9ca646921897cbadab06d6d0521a5749))
* **prompt:** remove retired v3 review instructions from v4 prompts ([#2002](https://github.com/misospace/pr-reviewer-action/issues/2002)) ([9a46124](https://github.com/misospace/pr-reviewer-action/commit/9a461249b2bb27ce6265ffebd5ffcdca29042e69))
* **publish:** restore visible review model and build attribution ([#2001](https://github.com/misospace/pr-reviewer-action/issues/2001)) ([acd28c9](https://github.com/misospace/pr-reviewer-action/commit/acd28c94cce154fd62ff0b300c8567fcd802b9a4))
* replace the contradictory binary verdict with an explicit abstention ([#1973](https://github.com/misospace/pr-reviewer-action/issues/1973)) ([#1979](https://github.com/misospace/pr-reviewer-action/issues/1979)) ([7a12cd7](https://github.com/misospace/pr-reviewer-action/commit/7a12cd75dab1e43a0d68f5a4708db41bd33f0271))
* **review:** advertise available evidence tools ([#2015](https://github.com/misospace/pr-reviewer-action/issues/2015)) ([e80959a](https://github.com/misospace/pr-reviewer-action/commit/e80959a1b559d88e4344b9609ecc546dcd8eb5fa))
* **review:** close on investigation deadline ([#2005](https://github.com/misospace/pr-reviewer-action/issues/2005)) ([6aea386](https://github.com/misospace/pr-reviewer-action/commit/6aea3863fd7f857667796e908a4ad570a46b5e35))
* **review:** include linked issue evidence ([#2014](https://github.com/misospace/pr-reviewer-action/issues/2014)) ([be0a454](https://github.com/misospace/pr-reviewer-action/commit/be0a4542b0741bf27b68f9a68766e43e7c92cd25))
* **review:** mask snapshot source before paging ([#2023](https://github.com/misospace/pr-reviewer-action/issues/2023)) ([6f0158c](https://github.com/misospace/pr-reviewer-action/commit/6f0158cd42a4bd95eba00c8c5f4424de912d63b5))
* **review:** preserve and page review evidence ([#2026](https://github.com/misospace/pr-reviewer-action/issues/2026)) ([3a468ae](https://github.com/misospace/pr-reviewer-action/commit/3a468ae4dc1b186ecc97966a92a7937589bafc64))
* **review:** replay signed anthropic thinking ([#2004](https://github.com/misospace/pr-reviewer-action/issues/2004)) ([c2a7d7d](https://github.com/misospace/pr-reviewer-action/commit/c2a7d7d2c22bbc029b9a61cb3bcfe491947036d6))
* **runtime:** fail on premature action exit ([#2019](https://github.com/misospace/pr-reviewer-action/issues/2019)) ([8a92883](https://github.com/misospace/pr-reviewer-action/commit/8a9288352652a1b32f9e03a8715c420d3db808af))
* **tools:** fit comparisons on clipped pages ([#2011](https://github.com/misospace/pr-reviewer-action/issues/2011)) ([218bc38](https://github.com/misospace/pr-reviewer-action/commit/218bc380b87ff3b4d2a88823a5a354fce4359fc7))
* **tools:** page source reads and flag clipped results ([#2007](https://github.com/misospace/pr-reviewer-action/issues/2007)) ([7ccff96](https://github.com/misospace/pr-reviewer-action/commit/7ccff963a209e5470c0ab40d3234f085d815143b))


### Chores

* **container:** update image node (0266f6c → d1bc497) ([#1983](https://github.com/misospace/pr-reviewer-action/issues/1983)) ([afc6b4d](https://github.com/misospace/pr-reviewer-action/commit/afc6b4d53764fcde2abf132101eee63ecd1fa8a3))
* **container:** update image node (abe7e5a → 0266f6c) ([#1931](https://github.com/misospace/pr-reviewer-action/issues/1931)) ([9ca27f0](https://github.com/misospace/pr-reviewer-action/commit/9ca27f0c89d5efeb61ba885cb7384a15754f7a70))
* **deps:** lock file maintenance ([#1942](https://github.com/misospace/pr-reviewer-action/issues/1942)) ([38f6f24](https://github.com/misospace/pr-reviewer-action/commit/38f6f24348f220f50c0f6cffb7c9e477e0e2699e))
* **deps:** lock file maintenance ([#1986](https://github.com/misospace/pr-reviewer-action/issues/1986)) ([226f274](https://github.com/misospace/pr-reviewer-action/commit/226f274b5377048b99067e1bde0beb5a74f70f15))


### Documentation

* add vulnerability reporting section ([#1978](https://github.com/misospace/pr-reviewer-action/issues/1978)) ([8de017f](https://github.com/misospace/pr-reviewer-action/commit/8de017f593f1f725a5d2dfdf2d235147aa70223a))
* **brand:** prepare Kanmon for v4 ([#2000](https://github.com/misospace/pr-reviewer-action/issues/2000)) ([22e01cc](https://github.com/misospace/pr-reviewer-action/commit/22e01cc8020bbd60762f053a9b6bba2595728984))
* record the confirmed same-head operator re-review gap ([#1927](https://github.com/misospace/pr-reviewer-action/issues/1927)) ([#2027](https://github.com/misospace/pr-reviewer-action/issues/2027)) ([112ab81](https://github.com/misospace/pr-reviewer-action/commit/112ab8136f8aef857877f7306cf95fd2af27102b))


### Refactors

* **engine:** drop unused re-review plan ([#2013](https://github.com/misospace/pr-reviewer-action/issues/2013)) ([33d8416](https://github.com/misospace/pr-reviewer-action/commit/33d841627f53f2f91d790c43391a26720e60a08b))
* **jobs:** collapse duplicated identity-member validation into shared helpers ([#1982](https://github.com/misospace/pr-reviewer-action/issues/1982)) ([916b373](https://github.com/misospace/pr-reviewer-action/commit/916b3734a75cade14d06c44fd43e77f46e89d820))
* one shared pre-pass user-message builder for the claims and derived model passes ([#1937](https://github.com/misospace/pr-reviewer-action/issues/1937)) ([39b4fb2](https://github.com/misospace/pr-reviewer-action/commit/39b4fb234a763b471dcbbcd015223bc97f9f50d3))
* remove dead exports and deduplicate the requirement-id shape regex ([#1954](https://github.com/misospace/pr-reviewer-action/issues/1954)) ([c16c07e](https://github.com/misospace/pr-reviewer-action/commit/c16c07e32a3be7f39c78823d9028d5accd39bdc8))
* **review:** settle each verdict once ([#2021](https://github.com/misospace/pr-reviewer-action/issues/2021)) ([a3a8a96](https://github.com/misospace/pr-reviewer-action/commit/a3a8a96a6150ad2d374ebbf58a5147647b410002))
* simplify review architecture for v4 ([#1994](https://github.com/misospace/pr-reviewer-action/issues/1994)) ([59dcf55](https://github.com/misospace/pr-reviewer-action/commit/59dcf55c3d2fa509419a8747c094530e20e314fb))

## [3.11.2](https://github.com/misospace/pr-reviewer-action/compare/source-v3.11.1...source-v3.11.2) (2026-12-03)


### Bug Fixes

* **#1636:** stop vetoing approval on budget-stop coverage; one materiality bar for optional dependency evidence ([#1918](https://github.com/misospace/pr-reviewer-action/issues/1918)) ([9a0fb80](https://github.com/misospace/pr-reviewer-action/commit/9a0fb808acbc43c19be294c1e66a7b70d55dbf10))
* **ci:** avoid grep quiet pipelines under pipefail ([#1924](https://github.com/misospace/pr-reviewer-action/issues/1924)) ([dced4a2](https://github.com/misospace/pr-reviewer-action/commit/dced4a2e991e5a16b3db900a35d68ff10802d65d))


### Performance Improvements

* **ci-gate:** do not wait on code-scanning checks ([#1919](https://github.com/misospace/pr-reviewer-action/issues/1919)) ([1cb5450](https://github.com/misospace/pr-reviewer-action/commit/1cb5450f3691ef5f7f3169a47b114f76294c6e8a))
* **verdict:** bound closing-verdict retries to its deadline; stop re-sending the diff ([#1921](https://github.com/misospace/pr-reviewer-action/issues/1921)) ([e87ad42](https://github.com/misospace/pr-reviewer-action/commit/e87ad42e72a764a010a533e94331c76cf1a028e9))

## [3.11.1](https://github.com/misospace/pr-reviewer-action/compare/source-v3.11.0...source-v3.11.1) (2026-12-02)


### Bug Fixes

* **deps:** produce npm scope from exact merge-base/head snapshots ([#1915](https://github.com/misospace/pr-reviewer-action/issues/1915)) ([7275207](https://github.com/misospace/pr-reviewer-action/commit/7275207881b5f537e06f3299c6fc6cbf27cff12a))
* **deps:** update dependency astro (7.4.13 → 7.4.14) ([#1909](https://github.com/misospace/pr-reviewer-action/issues/1909)) ([7fbe165](https://github.com/misospace/pr-reviewer-action/commit/7fbe165943aaeb7ee0a606d6aafc0e66d70078d8))


### Refactors

* **state:** one shared definition for usage equality and terminal-state checks ([#1908](https://github.com/misospace/pr-reviewer-action/issues/1908)) ([ce0ddf3](https://github.com/misospace/pr-reviewer-action/commit/ce0ddf3a6980cafd39689c39934e37e26b8fbddb))

## [3.11.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.10.0...source-v3.11.0) (2026-12-01)


### Features

* **#1677:** compose the GitLab lane into the controller daemon ([#1875](https://github.com/misospace/pr-reviewer-action/issues/1875)) ([d29d833](https://github.com/misospace/pr-reviewer-action/commit/d29d8330c7afaf0204ba24d91b1a6930c08b85b4))
* **#1761:** make Kubernetes worker execution inherit chart deployment defaults ([#1795](https://github.com/misospace/pr-reviewer-action/issues/1795)) ([4272b8d](https://github.com/misospace/pr-reviewer-action/commit/4272b8da290efee5f036a122d18b5baa8573af4d))
* **#1762:** default the controller image to the chart's own release coordinate ([#1809](https://github.com/misospace/pr-reviewer-action/issues/1809)) ([5d58741](https://github.com/misospace/pr-reviewer-action/commit/5d58741d5adb0b1956c1a2efd9311a9df8dfd413))
* **#1765:** synthesize the instance config from chart-native forge, model, and repository values ([#1861](https://github.com/misospace/pr-reviewer-action/issues/1861)) ([13d3a71](https://github.com/misospace/pr-reviewer-action/commit/13d3a71f34f87bf8a6a0721428f13574d34a5366))
* **#1766:** synthesize the default Kubernetes executor profile from workerExecutor ([#1864](https://github.com/misospace/pr-reviewer-action/issues/1864)) ([52ed289](https://github.com/misospace/pr-reviewer-action/commit/52ed2891b81747dbfbcfc6937521ff537b681725))
* **#1767:** define shared worker/controller storage once in Helm values and derive the rest ([#1796](https://github.com/misospace/pr-reviewer-action/issues/1796)) ([e65abcc](https://github.com/misospace/pr-reviewer-action/commit/e65abccba2c870baaa9781e6b5963824e44be27a))
* **#1768:** Helm standard mode (webhook, admin, Service, HTTPRoute plumbing) and native root dashboard ([#1805](https://github.com/misospace/pr-reviewer-action/issues/1805)) ([0c83f98](https://github.com/misospace/pr-reviewer-action/commit/0c83f98b1d49e571e65ef7074ab497ee990e056e))
* **#1769:** pin a canonical minimal standard install as the Helm UX regression contract ([#1869](https://github.com/misospace/pr-reviewer-action/issues/1869)) ([4d59338](https://github.com/misospace/pr-reviewer-action/commit/4d5933820abed295e22e451228fa80160f6c9c60))
* **#1771:** render an explicit dashboard login state instead of unauthenticated data panels ([#1847](https://github.com/misospace/pr-reviewer-action/issues/1847)) ([9f27e98](https://github.com/misospace/pr-reviewer-action/commit/9f27e980bed753585e35854d4f2647a2a2ab7f61))
* **#1800:** reconcile discovered counterexamples against the merge contract before downgrading ([#1804](https://github.com/misospace/pr-reviewer-action/issues/1804)) ([78dc4f5](https://github.com/misospace/pr-reviewer-action/commit/78dc4f5989100e82e256e8d2ebf598c3266a5caf))
* **#1800:** settle change requests and unverified allegations against current-head evidence ([#1842](https://github.com/misospace/pr-reviewer-action/issues/1842)) ([e63681a](https://github.com/misospace/pr-reviewer-action/commit/e63681aabcda5fcdb346b4d25a02df1852e7aea7))
* **#1821:** default-enable npm registry evidence and compare exact published versions ([#1825](https://github.com/misospace/pr-reviewer-action/issues/1825)) ([e364df0](https://github.com/misospace/pr-reviewer-action/commit/e364df031fc6eb219eb1e2e9795b7a9f56c170e5))
* **#1854:** exact-head review checkpoint codec and fenced operator store ([#1863](https://github.com/misospace/pr-reviewer-action/issues/1863)) ([67a8cfa](https://github.com/misospace/pr-reviewer-action/commit/67a8cfaad508c0713a1dcb1d2a38f59792ba26ba))
* **admin:** make the rereview reason optional ([#1774](https://github.com/misospace/pr-reviewer-action/issues/1774)) ([#1897](https://github.com/misospace/pr-reviewer-action/issues/1897)) ([98d184c](https://github.com/misospace/pr-reviewer-action/commit/98d184c65cfb2388bcc41092a938db9c783a2cdc))
* **admin:** OIDC browser sessions for the operations dashboard ([#1770](https://github.com/misospace/pr-reviewer-action/issues/1770)) ([#1785](https://github.com/misospace/pr-reviewer-action/issues/1785)) ([dc04355](https://github.com/misospace/pr-reviewer-action/commit/dc0435528aae2bb56d16e0135cfd5e7edbc7b486))
* **admin:** wire force-rereview and cancel to the real controller seams ([#1781](https://github.com/misospace/pr-reviewer-action/issues/1781)) ([3cf2170](https://github.com/misospace/pr-reviewer-action/commit/3cf2170cd78ba83d97f37fd16f7edb41b5ddbbe7))
* assess source comments by semantic maintainability impact ([#1828](https://github.com/misospace/pr-reviewer-action/issues/1828)) ([a1f5189](https://github.com/misospace/pr-reviewer-action/commit/a1f5189c1c992fc598fa52bc99a4397d5b235e88))
* **deps:** update node.js (26.13.1 → v26.14.0) ([#1889](https://github.com/misospace/pr-reviewer-action/issues/1889)) ([54513fd](https://github.com/misospace/pr-reviewer-action/commit/54513fd06b371bc28ca64a2042b14e3d7db8c7a3))


### Bug Fixes

* **#1763:** parse image/OCI-chart identities into the trusted dependency scope and settle their evidence rows ([#1782](https://github.com/misospace/pr-reviewer-action/issues/1782)) ([4e672b8](https://github.com/misospace/pr-reviewer-action/commit/4e672b82178ed96402017ddecfd77bb3bd38c607))
* **#1773:** derive the API TLS SNI so an IP-literal KUBERNETES_SERVICE_HOST verifies against kubernetes.default.svc ([#1778](https://github.com/misospace/pr-reviewer-action/issues/1778)) ([9f046f8](https://github.com/misospace/pr-reviewer-action/commit/9f046f8fc4fef26d0d454fe0b03b12889ae565d2))
* **#1784:** recognize release-named Flux manifests in the remaining name-only surface patterns ([#1815](https://github.com/misospace/pr-reviewer-action/issues/1815)) ([934e16c](https://github.com/misospace/pr-reviewer-action/commit/934e16c0ddbc979bcbf97c9220fa5a487e1160ad))
* **#1787:** keep a bounded failure reason off a split surrogate pair ([#1879](https://github.com/misospace/pr-reviewer-action/issues/1879)) ([ce031be](https://github.com/misospace/pr-reviewer-action/commit/ce031be152ed0996450eba2caa20a82b8adac431))
* **#1790:** keep tools on the Anthropic verdict turn for prompt-cache prefix parity ([#1874](https://github.com/misospace/pr-reviewer-action/issues/1874)) ([a3365ba](https://github.com/misospace/pr-reviewer-action/commit/a3365bada58ed822b8e363268c2cc236c880dacb))
* **#1792:** settle refused publications as failed in the queue record ([#1876](https://github.com/misospace/pr-reviewer-action/issues/1876)) ([fbaf24c](https://github.com/misospace/pr-reviewer-action/commit/fbaf24c2ad430ce11e04b1e415490838e47cd5f3))
* **#1820:** settle test-run obligations from trusted explicit CI job identities ([#1823](https://github.com/misospace/pr-reviewer-action/issues/1823)) ([29f916e](https://github.com/misospace/pr-reviewer-action/commit/29f916e812353e5634872b0cbc5798e34b410294))
* **#1822:** render per-obligation settlement rejection diagnostics ([#1848](https://github.com/misospace/pr-reviewer-action/issues/1848)) ([3d66dfa](https://github.com/misospace/pr-reviewer-action/commit/3d66dfa9f54debf153fb84b682832a2e5bab3503))
* **#1826:** key npm side provenance by raw block identity ([#1860](https://github.com/misospace/pr-reviewer-action/issues/1860)) ([6135cb8](https://github.com/misospace/pr-reviewer-action/commit/6135cb8c8573b7d1ff6ac7b53161d7a18fb23b74))
* **#1834:** do not classify project license metadata edits as dependency upgrades ([#1852](https://github.com/misospace/pr-reviewer-action/issues/1852)) ([cc9d477](https://github.com/misospace/pr-reviewer-action/commit/cc9d477ac6ca55ea83001389a98648473b0407a0))
* **#1835:** withhold certification when the reviewer's own record contradicts a categorical blocker ([#1843](https://github.com/misospace/pr-reviewer-action/issues/1843)) ([5167b70](https://github.com/misospace/pr-reviewer-action/commit/5167b70c6993f40cad780c55e0fe329a2c89b506))
* **#1837:** settle a deliberate zero-tool-call native-loop review as a complete corpus review ([#1846](https://github.com/misospace/pr-reviewer-action/issues/1846)) ([67cc09e](https://github.com/misospace/pr-reviewer-action/commit/67cc09e8092c7e79e09b803a76365d0180f37a02))
* **#1845:** define the material-unknowns materiality bar in the declaration guidance ([#1849](https://github.com/misospace/pr-reviewer-action/issues/1849)) ([cff26d5](https://github.com/misospace/pr-reviewer-action/commit/cff26d5b36bb253c9692bd6e19fdc29adbd55fdd))
* align verification and materiality guidance ([#1903](https://github.com/misospace/pr-reviewer-action/issues/1903)) ([f864501](https://github.com/misospace/pr-reviewer-action/commit/f864501faf0d1cad5bb9137c85ac54ecb7d5f63d))
* allow nested GitLab project paths in adoption lists ([#1810](https://github.com/misospace/pr-reviewer-action/issues/1810)) ([#1905](https://github.com/misospace/pr-reviewer-action/issues/1905)) ([0dc1a84](https://github.com/misospace/pr-reviewer-action/commit/0dc1a84b2e5fe4273fabe39c3c561fdaab76514b))
* authenticate GitHub follow-up reads ([#1901](https://github.com/misospace/pr-reviewer-action/issues/1901)) ([04d342c](https://github.com/misospace/pr-reviewer-action/commit/04d342cd20101e9bda16f719d37e2caadd63076c))
* avoid CI evidence receipt ID collisions ([#1899](https://github.com/misospace/pr-reviewer-action/issues/1899)) ([d83ed42](https://github.com/misospace/pr-reviewer-action/commit/d83ed421cdf709cd6ef9a9a3601f30092069569c))
* avoid re-emitting unreviewed bot findings ([#1907](https://github.com/misospace/pr-reviewer-action/issues/1907)) ([b319587](https://github.com/misospace/pr-reviewer-action/commit/b3195879bbdb9b848ae3fbde1e7a7cff76582932))
* avoid repeating coverage completion prompt ([#1902](https://github.com/misospace/pr-reviewer-action/issues/1902)) ([1550808](https://github.com/misospace/pr-reviewer-action/commit/15508082d9fc8cc69ca694157ebb5f24f64cc260))
* avoid verdict repair for extra requirement rows ([#1906](https://github.com/misospace/pr-reviewer-action/issues/1906)) ([aa0158a](https://github.com/misospace/pr-reviewer-action/commit/aa0158ab31e3bd776ef2f8795430904553912308))
* **chart:** refuse a null serviceMonitor section while the monitor is enabled ([#1890](https://github.com/misospace/pr-reviewer-action/issues/1890)) ([cf40396](https://github.com/misospace/pr-reviewer-action/commit/cf40396502ebfb7eabaf5a96fa0e10e7d5d6a64d))
* **ci:** restore scheduled eval on the local inference route ([#1884](https://github.com/misospace/pr-reviewer-action/issues/1884)) ([a201d94](https://github.com/misospace/pr-reviewer-action/commit/a201d94a8b5f56c132007b9eee28270b8856f2c4))
* **claims:** focus review on counterexamples ([#1896](https://github.com/misospace/pr-reviewer-action/issues/1896)) ([4a5e9c5](https://github.com/misospace/pr-reviewer-action/commit/4a5e9c5502ddf1a4ebef4e0553b76b3780170566))
* **config:** canonicalize adoption allowlist/denylist entry case ([#1783](https://github.com/misospace/pr-reviewer-action/issues/1783)) ([#1811](https://github.com/misospace/pr-reviewer-action/issues/1811)) ([d268465](https://github.com/misospace/pr-reviewer-action/commit/d268465edcec67e5e43d6e0dc10c464e57ad3813))
* continue investigation after evidence acquisition ([#1898](https://github.com/misospace/pr-reviewer-action/issues/1898)) ([ad0b51b](https://github.com/misospace/pr-reviewer-action/commit/ad0b51b3bddae2d194ea7e2af7399e363af5c464))
* **controller:** authenticate the GitHub publication-gate head read ([#1780](https://github.com/misospace/pr-reviewer-action/issues/1780)) ([#1813](https://github.com/misospace/pr-reviewer-action/issues/1813)) ([08a8199](https://github.com/misospace/pr-reviewer-action/commit/08a81999692a2226f4789a6b5b686a8fc80246e9))
* **deps:** update dependency @types/node (26.6.10 → 26.6.11) ([#1824](https://github.com/misospace/pr-reviewer-action/issues/1824)) ([65616e5](https://github.com/misospace/pr-reviewer-action/commit/65616e52c872f877242ac6fc2dc153038c34e6ea))
* **deps:** update dependency @types/node (26.6.6 → 26.6.7) ([#1818](https://github.com/misospace/pr-reviewer-action/issues/1818)) ([e8245a4](https://github.com/misospace/pr-reviewer-action/commit/e8245a407b42ecd11af92fb9e979f3503f6649f7))
* **deps:** update dependency @types/node (26.6.7 → 26.6.10) ([#1819](https://github.com/misospace/pr-reviewer-action/issues/1819)) ([d13c53b](https://github.com/misospace/pr-reviewer-action/commit/d13c53b9f58e7150ae41c305b3984ab3335099cd))
* derive receipts without tool traces ([#1885](https://github.com/misospace/pr-reviewer-action/issues/1885)) ([f8678aa](https://github.com/misospace/pr-reviewer-action/commit/f8678aa72d64b786edecb5dd41071d2d0cf96354))
* detect dependency pin changes in scaffolds ([#1888](https://github.com/misospace/pr-reviewer-action/issues/1888)) ([70f1f89](https://github.com/misospace/pr-reviewer-action/commit/70f1f899a56c63944b6fc5c464d07d019c40dfce))
* **evals:** replay the agentic corpus from pinned fixtures ([#1799](https://github.com/misospace/pr-reviewer-action/issues/1799)) ([#1803](https://github.com/misospace/pr-reviewer-action/issues/1803)) ([da3a509](https://github.com/misospace/pr-reviewer-action/commit/da3a50901fbf22a7c244939072936cccc4bfc83e))
* **images:** ship ca-certificates and surface git stderr in acquisition failures ([#1775](https://github.com/misospace/pr-reviewer-action/issues/1775)) ([#1786](https://github.com/misospace/pr-reviewer-action/issues/1786)) ([b4245a5](https://github.com/misospace/pr-reviewer-action/commit/b4245a502e2c714c80ea36009504384c73c4e464))
* keep redirect-base path prefix in OIDC browser return targets ([#1891](https://github.com/misospace/pr-reviewer-action/issues/1891)) ([c46a949](https://github.com/misospace/pr-reviewer-action/commit/c46a9496ae4ced3f496d7313bbf8540b834401a6))
* **platform:** route GitHub ancillary forge writes through the platform seam ([#1798](https://github.com/misospace/pr-reviewer-action/issues/1798)) ([770b432](https://github.com/misospace/pr-reviewer-action/commit/770b432d38b2e1840d3071b271e5a46124c35e8e))
* preserve reviewer-declared unknowns in incomplete reviews ([#1887](https://github.com/misospace/pr-reviewer-action/issues/1887)) ([089ac4e](https://github.com/misospace/pr-reviewer-action/commit/089ac4ea2ec48b64776a021fcca3025717e656f7))
* preserve trusted dependency scope alongside license metadata ([#1881](https://github.com/misospace/pr-reviewer-action/issues/1881)) ([36e42d2](https://github.com/misospace/pr-reviewer-action/commit/36e42d224b9cb0a37ed133b075c641f664319437))
* preserve Unicode in publication details ([#1900](https://github.com/misospace/pr-reviewer-action/issues/1900)) ([7ed5615](https://github.com/misospace/pr-reviewer-action/commit/7ed56155edf46c44e2c4039de5916b436d431a95))
* preserve version case in dependency evidence ([#1865](https://github.com/misospace/pr-reviewer-action/issues/1865)) ([eeeff6e](https://github.com/misospace/pr-reviewer-action/commit/eeeff6eae586b532bd86549b6c5ba9136267d7a5))
* project release and compare tool responses ([#1883](https://github.com/misospace/pr-reviewer-action/issues/1883)) ([bae2ab4](https://github.com/misospace/pr-reviewer-action/commit/bae2ab479dbc5dca3e967c9d1020635206d9480b))
* **prompt:** clarify corpus authority ([#1886](https://github.com/misospace/pr-reviewer-action/issues/1886)) ([ae71bc0](https://github.com/misospace/pr-reviewer-action/commit/ae71bc048e4fc10a7ad012b1b13e2d9ea08c8637))
* reconcile evidence-backed requirement applicability ([#1867](https://github.com/misospace/pr-reviewer-action/issues/1867)) ([c5641e2](https://github.com/misospace/pr-reviewer-action/commit/c5641e26b50e020515efc68764c19b1803e98d7f))
* redact base64 bearer credentials ([#1857](https://github.com/misospace/pr-reviewer-action/issues/1857)) ([7184c48](https://github.com/misospace/pr-reviewer-action/commit/7184c489a63c8537961d15f7ed04f9cebb0607c2))
* skip terminal native-loop provider retries ([#1882](https://github.com/misospace/pr-reviewer-action/issues/1882)) ([f856791](https://github.com/misospace/pr-reviewer-action/commit/f8567919f4f89cf00ad33fa7518ec82f69f391ed))


### Chores

* **#1788:** run the JS alert-suppression query so in-source codeql comments take effect ([#1816](https://github.com/misospace/pr-reviewer-action/issues/1816)) ([9610917](https://github.com/misospace/pr-reviewer-action/commit/9610917c291b95a7cd9b78ecaf817d7fc5573837))
* adopt AGPL-3.0-only ([#1832](https://github.com/misospace/pr-reviewer-action/issues/1832)) ([62234e7](https://github.com/misospace/pr-reviewer-action/commit/62234e7c58cb1e9a9f114f730abe2fd12326171e))
* **container:** update image node (0c6375b → abe7e5a) ([#1839](https://github.com/misospace/pr-reviewer-action/issues/1839)) ([86b02d4](https://github.com/misospace/pr-reviewer-action/commit/86b02d4f7432efb4be2ef44764d1d0dac8de842f))
* **container:** update image node (e6bedef → 0c6375b) ([#1814](https://github.com/misospace/pr-reviewer-action/issues/1814)) ([a2217a8](https://github.com/misospace/pr-reviewer-action/commit/a2217a898c571b209ed20f41d0516f9cfab803a8))
* **deps:** lock file maintenance ([#1794](https://github.com/misospace/pr-reviewer-action/issues/1794)) ([3379161](https://github.com/misospace/pr-reviewer-action/commit/3379161b402f52684343f82af848c4c381dd8e92))
* **deps:** lock file maintenance ([#1870](https://github.com/misospace/pr-reviewer-action/issues/1870)) ([e980d2a](https://github.com/misospace/pr-reviewer-action/commit/e980d2a2219dd4bd137e512b7df92c8aa6b4ea14))
* disable experimental claim pre-pass in dogfood ([#1904](https://github.com/misospace/pr-reviewer-action/issues/1904)) ([5773380](https://github.com/misospace/pr-reviewer-action/commit/57733802cae25b9a8062e1a9a93b158adb633c9f))


### Documentation

* require concise source comments ([#1827](https://github.com/misospace/pr-reviewer-action/issues/1827)) ([ed1a0a2](https://github.com/misospace/pr-reviewer-action/commit/ed1a0a20b5a37cd6b08b7d913e2df667c90aa53a))


### Refactors

* **chart:** drop the no-op default in the serviceMonitor copy ([#1895](https://github.com/misospace/pr-reviewer-action/issues/1895)) ([ce65c41](https://github.com/misospace/pr-reviewer-action/commit/ce65c41aad90c81529df626b96f5d886e3bb3e56))
* dedupe CI-checks read and npm delta list rendering ([#1850](https://github.com/misospace/pr-reviewer-action/issues/1850)) ([c5a8842](https://github.com/misospace/pr-reviewer-action/commit/c5a88428e1c613c39dd93be72b81c60e43cd384e))
* **model:** re-export the pinned verdict schema from its one definition ([#1817](https://github.com/misospace/pr-reviewer-action/issues/1817)) ([c9192dd](https://github.com/misospace/pr-reviewer-action/commit/c9192dde091451db91f4c35f805be57d539ebac7))

## [3.10.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.9.0...source-v3.10.0) (2026-11-21)


### Features

* **charts:** publish the self-hosted Helm chart to GHCR as an OCI artifact ([#1708](https://github.com/misospace/pr-reviewer-action/issues/1708)) ([#1732](https://github.com/misospace/pr-reviewer-action/issues/1732)) ([9d1063b](https://github.com/misospace/pr-reviewer-action/commit/9d1063b14417aa3b6cd5f1de64405721d04b4a24))
* **dashboard:** redesign the operations console into a product-quality operator UI ([#1717](https://github.com/misospace/pr-reviewer-action/issues/1717)) ([#1754](https://github.com/misospace/pr-reviewer-action/issues/1754)) ([516a7d8](https://github.com/misospace/pr-reviewer-action/commit/516a7d81071c2a70ac922005e52bee859e1c5853))
* **images:** publish controller/worker images for PRs, commits, and releases ([#1704](https://github.com/misospace/pr-reviewer-action/issues/1704)) ([#1731](https://github.com/misospace/pr-reviewer-action/issues/1731)) ([1da77ee](https://github.com/misospace/pr-reviewer-action/commit/1da77eea5f817ff54b877cd546fff5f3932a1a9d))
* **operator:** poll configured repositories every 15m by default ([#1719](https://github.com/misospace/pr-reviewer-action/issues/1719)) ([#1720](https://github.com/misospace/pr-reviewer-action/issues/1720)) ([12ba335](https://github.com/misospace/pr-reviewer-action/commit/12ba3353db712a32a69b4ed043d0dc9ba7dce2b9))
* **platform:** GitLab forge adapter — seam, intake, read/publish adapters ([#740](https://github.com/misospace/pr-reviewer-action/issues/740)) ([#1733](https://github.com/misospace/pr-reviewer-action/issues/1733)) ([0eaa122](https://github.com/misospace/pr-reviewer-action/commit/0eaa1221af783723c3ca08d27807a58eb82b85ce))


### Bug Fixes

* **#1718:** bind the reconcile schedule through the daemon's canonical poll composition ([#1751](https://github.com/misospace/pr-reviewer-action/issues/1751)) ([528e033](https://github.com/misospace/pr-reviewer-action/commit/528e033933b29a8bc0da2390e61e5a2250924a56))
* **#1723:** carry the delivering installation identity into webhook-minted jobs ([#1757](https://github.com/misospace/pr-reviewer-action/issues/1757)) ([fa74d01](https://github.com/misospace/pr-reviewer-action/commit/fa74d013df8471c98f491e49b934211b0ba46b77))
* **#1724:** a material unknown can no longer exit the requirement trace without an explanation ([#1745](https://github.com/misospace/pr-reviewer-action/issues/1745)) ([83af758](https://github.com/misospace/pr-reviewer-action/commit/83af7581679458b7e0f6d265ee1fba8228c1a140))
* **#1729:** require model confirmation before `investigation-complete` ([#1735](https://github.com/misospace/pr-reviewer-action/issues/1735)) ([99c4377](https://github.com/misospace/pr-reviewer-action/commit/99c4377c38700856db927b08c69f3f7c0faf9e34))
* **#1741:** refuse moving-ref retags by superseded runs via a live-coordinate guard ([#1747](https://github.com/misospace/pr-reviewer-action/issues/1747)) ([8b879e9](https://github.com/misospace/pr-reviewer-action/commit/8b879e991f54da246b3febbf2392a051640d7ee8))
* **#1741:** resume a partially published controller/worker image pair ([#1743](https://github.com/misospace/pr-reviewer-action/issues/1743)) ([2e59cbc](https://github.com/misospace/pr-reviewer-action/commit/2e59cbc18ac8f9dc0f7522c9df526c03c4eb72a7))
* **#1749:** scope linked umbrella requirements out of non-closing child PRs ([#1750](https://github.com/misospace/pr-reviewer-action/issues/1750)) ([eab908a](https://github.com/misospace/pr-reviewer-action/commit/eab908abc85fb6f15ff4b6e4471e369950b84e9b))
* **#1753:** satisfied runtime rows without an emitted enforcement citation are advisory proof-shape omissions ([112a727](https://github.com/misospace/pr-reviewer-action/commit/112a727353262f07e1ebc92e77ce6f592bc79e3b))
* **chart:** default operator NetworkPolicies OFF ([#1715](https://github.com/misospace/pr-reviewer-action/issues/1715)) ([#1716](https://github.com/misospace/pr-reviewer-action/issues/1716)) ([f1bc606](https://github.com/misospace/pr-reviewer-action/commit/f1bc6064d5584e3894036fa442b1ef41ca8e92ef))
* **chart:** fix fsGroup-provisioned claim roots with a fix-roots init container ([#1725](https://github.com/misospace/pr-reviewer-action/issues/1725)) ([#1736](https://github.com/misospace/pr-reviewer-action/issues/1736)) ([741a028](https://github.com/misospace/pr-reviewer-action/commit/741a0283991b40c570d5476a112602746995274b))
* **chart:** give workers their own model-endpoint egress exception ([#1709](https://github.com/misospace/pr-reviewer-action/issues/1709)) ([#1739](https://github.com/misospace/pr-reviewer-action/issues/1739)) ([a17c93e](https://github.com/misospace/pr-reviewer-action/commit/a17c93e99229a4c5aaadb2d710fb65d2cf89371b))
* **chart:** project the controller's service-account token via the bjw-s common 5.x 'pod' key ([#1728](https://github.com/misospace/pr-reviewer-action/issues/1728)) ([0b1b011](https://github.com/misospace/pr-reviewer-action/commit/0b1b0111d0fd875d670a155b55c7ebfd28387126)), closes [#1712](https://github.com/misospace/pr-reviewer-action/issues/1712)
* **chart:** render fix-roots for controller-only installs ([#1737](https://github.com/misospace/pr-reviewer-action/issues/1737)) ([388f9c2](https://github.com/misospace/pr-reviewer-action/commit/388f9c22e7cdd2cccdcc33569e662f997f4ea043))
* **chart:** sanitize credential env names exactly like the runtime's credentialEnvName ([#1710](https://github.com/misospace/pr-reviewer-action/issues/1710)) ([#1730](https://github.com/misospace/pr-reviewer-action/issues/1730)) ([7830548](https://github.com/misospace/pr-reviewer-action/commit/78305486e304614f48211dfb871d920429fc4ecf))
* **controller:** honor default-evidence-profile: null as 'not configured' ([#1711](https://github.com/misospace/pr-reviewer-action/issues/1711)) ([#1734](https://github.com/misospace/pr-reviewer-action/issues/1734)) ([1d81c72](https://github.com/misospace/pr-reviewer-action/commit/1d81c727c051ab157779586983d454c3e2b1deec))
* **deps:** update dependency astro (7.4.12 → 7.4.13) ([#1721](https://github.com/misospace/pr-reviewer-action/issues/1721)) ([46ae5bf](https://github.com/misospace/pr-reviewer-action/commit/46ae5bfd84413cd654bddd51b6693d56ebd57398))
* **enforcement:** credit head-bound Tests and combined test CI for full-suite required checks ([#1703](https://github.com/misospace/pr-reviewer-action/issues/1703)) ([a64d7e9](https://github.com/misospace/pr-reviewer-action/commit/a64d7e9f21d8bf6579bd3d300f7c58bbb16e0973))
* **enforcement:** settle dependency provenance only from the authoritative registry document ([#1748](https://github.com/misospace/pr-reviewer-action/issues/1748)) ([0cd1863](https://github.com/misospace/pr-reviewer-action/commit/0cd1863235f042e51864356ecdcc4bcbe569522a))
* **enforcement:** settle gathered dependency evidence before the budget stop and attribute gh_api upstream lookups ([#1726](https://github.com/misospace/pr-reviewer-action/issues/1726)) ([#1746](https://github.com/misospace/pr-reviewer-action/issues/1746)) ([912ea65](https://github.com/misospace/pr-reviewer-action/commit/912ea650155cbc768a82a2f5e5ab06010b2c98fa))
* **images:** publish only the exact SemVer release alias ([#1742](https://github.com/misospace/pr-reviewer-action/issues/1742)) ([#1744](https://github.com/misospace/pr-reviewer-action/issues/1744)) ([3a47709](https://github.com/misospace/pr-reviewer-action/commit/3a4770901ec465d0df4280f81aaf3d22d11ea1b8))
* **images:** ship pgrep and expose spawn refusals ([#1722](https://github.com/misospace/pr-reviewer-action/issues/1722)) ([#1727](https://github.com/misospace/pr-reviewer-action/issues/1727)) ([7d96b1d](https://github.com/misospace/pr-reviewer-action/commit/7d96b1d163e02b835778a8526475996d948df361))


### Chores

* add LiteLLM review session affinity ([#1755](https://github.com/misospace/pr-reviewer-action/issues/1755)) ([9ba1a85](https://github.com/misospace/pr-reviewer-action/commit/9ba1a85ec0f4c423f3f6eb85c9d7a0c068bf1d72))


### Documentation

* **#1714:** document the Kubernetes API egress exception for kube-proxy-replacement clusters ([#1738](https://github.com/misospace/pr-reviewer-action/issues/1738)) ([1af0edd](https://github.com/misospace/pr-reviewer-action/commit/1af0edd0101b4c666ec64c0f1b3ec726aa7d8877))
* **chart:** document reaching the admin dashboard from outside the pod ([#1740](https://github.com/misospace/pr-reviewer-action/issues/1740)) ([28f4a05](https://github.com/misospace/pr-reviewer-action/commit/28f4a057a38ace932d8743fa11dd0a31d4aaacce))

## [3.9.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.8.0...source-v3.9.0) (2026-11-18)


### Features

* **#1165:** read trusted Tangled current head from knot patch records ([#1527](https://github.com/misospace/pr-reviewer-action/issues/1527)) ([6b9fdd7](https://github.com/misospace/pr-reviewer-action/commit/6b9fdd78da735a342b0b91a2e4804623c9dca1b9))
* **#1257:** add publish-status output to disambiguate superseded runs ([#1313](https://github.com/misospace/pr-reviewer-action/issues/1313)) ([1b7ff5f](https://github.com/misospace/pr-reviewer-action/commit/1b7ff5f1215d2753341e5ad5089401d3b42d4fd9))
* **#1294:** wire the follow-up controller — consume follow_up events in Action and operator modes ([#1299](https://github.com/misospace/pr-reviewer-action/issues/1299)) ([8223ad0](https://github.com/misospace/pr-reviewer-action/commit/8223ad0061606455f27c923358386e74b16f4c0d))
* **#1295:** durable cross-process RateLimitStore for follow-up Q&A budgets ([#1318](https://github.com/misospace/pr-reviewer-action/issues/1318)) ([298d579](https://github.com/misospace/pr-reviewer-action/commit/298d579346fdd17a79d47daf4158d17b4140b9d2))
* **#1301:** refuse closed/merged PRs at shared review admission ([#1303](https://github.com/misospace/pr-reviewer-action/issues/1303)) ([4815925](https://github.com/misospace/pr-reviewer-action/commit/4815925aec629bb23e0dd87f694ac242650ef323))
* **#1337:** dependency-upgrade coverage accounting ([#1356](https://github.com/misospace/pr-reviewer-action/issues/1356)) ([b6788fd](https://github.com/misospace/pr-reviewer-action/commit/b6788fd0d09975aa0e84e078806d0d5ac12d29d3))
* **#1343:** owner-anchored enforcement citation acceptance ([#1345](https://github.com/misospace/pr-reviewer-action/issues/1345)) ([688ebd6](https://github.com/misospace/pr-reviewer-action/commit/688ebd6832b548a86080da8552e92be5b6f2602a))
* **#1348:** wire the production controller daemon/runtime ([#1353](https://github.com/misospace/pr-reviewer-action/issues/1353)) ([1c7b4be](https://github.com/misospace/pr-reviewer-action/commit/1c7b4bef10d8972558ba67cd677cd3fac1a012b3))
* **#1349:** read-only operator MCP endpoint for reviews, findings, and review policy ([#1373](https://github.com/misospace/pr-reviewer-action/issues/1373)) ([b54200f](https://github.com/misospace/pr-reviewer-action/commit/b54200fee25137320a09674c17d54a0ede59e5f7))
* **#1369:** evolve post-review confidence scorer into independent merge-safety verifier ([#1371](https://github.com/misospace/pr-reviewer-action/issues/1371)) ([7fc3073](https://github.com/misospace/pr-reviewer-action/commit/7fc307374ad865f67e6d3ee309a50fa36c6e6d3b))
* **#1380:** suppress low-value generated claims on dependency-update PRs ([#1382](https://github.com/misospace/pr-reviewer-action/issues/1382)) ([ce595cf](https://github.com/misospace/pr-reviewer-action/commit/ce595cf7a8e2863f3674c5bba9d3cac6b419a7d7))
* **#1422:** add an optional RuntimeClass pin to the Kubernetes executor spec ([#1441](https://github.com/misospace/pr-reviewer-action/issues/1441)) ([beaba29](https://github.com/misospace/pr-reviewer-action/commit/beaba296e4443519cc3cfea08e716e0e54f0725a))
* **#1423:** optional admission guardrails for controller SA writes ([#1431](https://github.com/misospace/pr-reviewer-action/issues/1431)) ([ecf37f9](https://github.com/misospace/pr-reviewer-action/commit/ecf37f9bfbab740ff9e5eab638ddd3381b57e073))
* **#1425:** publish a bounded machine-readable review-bundle/v1 per run ([#1437](https://github.com/misospace/pr-reviewer-action/issues/1437)) ([860da38](https://github.com/misospace/pr-reviewer-action/commit/860da38593a1c60eda60d6219797961e768b9225))
* **#1426:** keep re-reviews anchored to the full PR; name the prior-head delta as advisory scope ([#1434](https://github.com/misospace/pr-reviewer-action/issues/1434)) ([063f165](https://github.com/misospace/pr-reviewer-action/commit/063f1654f2f5b41f74785e6544189084c2d19299))
* **#1428:** send a URL-userinfo model credential as HTTP Basic ([#1439](https://github.com/misospace/pr-reviewer-action/issues/1439)) ([534ca06](https://github.com/misospace/pr-reviewer-action/commit/534ca062441035d572a5385a5c85dfb8d5aa1281))
* **#1433:** carry the forge API base URL in the [#733](https://github.com/misospace/pr-reviewer-action/issues/733) execution envelope ([#1438](https://github.com/misospace/pr-reviewer-action/issues/1438)) ([2f4cc9f](https://github.com/misospace/pr-reviewer-action/commit/2f4cc9f4e686edc9eb3d5118c5423e3182a88e85))
* **#1440:** carry forge-integration identity from intake to execution envelope ([#1443](https://github.com/misospace/pr-reviewer-action/issues/1443)) ([5d633dc](https://github.com/misospace/pr-reviewer-action/commit/5d633dc684cde695ea9ed1ffddb7d196236eac61))
* **#1445:** report why a reconciliation pass refused a queue handoff ([#1451](https://github.com/misospace/pr-reviewer-action/issues/1451)) ([7d2c69a](https://github.com/misospace/pr-reviewer-action/commit/7d2c69a7a15db8d9b65c7509fe2105cefdb335bb))
* **#1448:** derive implicit architectural falsification obligations ([#1453](https://github.com/misospace/pr-reviewer-action/issues/1453)) ([48db7c6](https://github.com/misospace/pr-reviewer-action/commit/48db7c68fb01344211de32a4ed01ee2dfe46ccf4))
* **#1449:** withhold trusted approval for unresolved derived obligations ([2bdbab0](https://github.com/misospace/pr-reviewer-action/commit/2bdbab0dcb2a1ea4335cc9e086732dd3b16153da))
* **#1449:** withhold trusted approval for unresolved derived obligations ([c513e31](https://github.com/misospace/pr-reviewer-action/commit/c513e31bceb74a0e54f28734a9e328c342f50fd0))
* **#1452:** route every forge read and write through the forge capability ([#1454](https://github.com/misospace/pr-reviewer-action/issues/1454)) ([3d4be2d](https://github.com/misospace/pr-reviewer-action/commit/3d4be2d5e27c68fb38db321f90372b775e308344))
* **#1455:** publish the verifier's unscored cause, latency and token usage ([#1457](https://github.com/misospace/pr-reviewer-action/issues/1457)) ([ab60340](https://github.com/misospace/pr-reviewer-action/commit/ab6034090bb773fd44f6aa2e92c35885eeb7214c))
* **#1478:** isolate the confidence verifier's endpoint, credential, and model from the primary lane ([68a3b44](https://github.com/misospace/pr-reviewer-action/commit/68a3b442adf5a8893e82434dc3c21c41e985d25f))
* **#1478:** isolate the confidence verifier's endpoint, credential, and model from the primary lane ([0f532c9](https://github.com/misospace/pr-reviewer-action/commit/0f532c92e26a98a01462fc75cf403a18832e4426))
* **#1496:** carry the operator model selection in the execution envelope ([#1571](https://github.com/misospace/pr-reviewer-action/issues/1571)) ([4e15f6f](https://github.com/misospace/pr-reviewer-action/commit/4e15f6fb9adfd93fd35bb9cf28bfbeaa80b03a2f))
* **#1506:** make requirement trace first-class in native-loop planning and reserve evidence budget ([#1519](https://github.com/misospace/pr-reviewer-action/issues/1519)) ([e1a7516](https://github.com/misospace/pr-reviewer-action/commit/e1a7516264c7639773300c2a5edd5669bce84fbc))
* **#1515:** add the run-wide inference governor with priority-scheduled admission ([#1530](https://github.com/misospace/pr-reviewer-action/issues/1530)) ([a2ef0e4](https://github.com/misospace/pr-reviewer-action/commit/a2ef0e491ade5a3ef2f2799a298068760decb948))
* **#1516:** safe re-review evidence reuse — seed proven-identical prior evidence candidates, never carry verdict authority ([#1565](https://github.com/misospace/pr-reviewer-action/issues/1565)) ([0f5357b](https://github.com/misospace/pr-reviewer-action/commit/0f5357bdd286cfc46712763ba753f76107f73f99))
* **#1518:** publish a versioned machine-readable remediation handoff ([#1522](https://github.com/misospace/pr-reviewer-action/issues/1522)) ([5ee9a2d](https://github.com/misospace/pr-reviewer-action/commit/5ee9a2d8005a0ea9775a9a0bcba2b9aee424d12e))
* **#1521:** name the unresolved review-obligation rows in the published handoff ([#1539](https://github.com/misospace/pr-reviewer-action/issues/1539)) ([0e33c33](https://github.com/misospace/pr-reviewer-action/commit/0e33c3356d9f29b662b18777f32a907d2e4aad88))
* **#1521:** publish complete blocking review obligations ([#1553](https://github.com/misospace/pr-reviewer-action/issues/1553)) ([816a38b](https://github.com/misospace/pr-reviewer-action/commit/816a38bc06f4ffc4ea21c8736c0ba8a1410939fa))
* **#1538:** disclose the merge-gating id lists the handoff byte budget dropped ([875f637](https://github.com/misospace/pr-reviewer-action/commit/875f6372016030d1e426ba6a37905c03c248cae7))
* **#1538:** disclose the merge-gating id lists the handoff byte budget dropped ([4be4b0c](https://github.com/misospace/pr-reviewer-action/commit/4be4b0cfe65f0adeeb22c9dd30b56baf3eae7ef7))
* **#1541:** disclose the merge-gating ids the shared id bound dropped ([#1546](https://github.com/misospace/pr-reviewer-action/issues/1546)) ([6a0b650](https://github.com/misospace/pr-reviewer-action/commit/6a0b650a278b861db1af53269abdd844ef520f70))
* **#1576:** publish a machine-verifiable trusted-review attestation ([#1580](https://github.com/misospace/pr-reviewer-action/issues/1580)) ([ee25770](https://github.com/misospace/pr-reviewer-action/commit/ee257707922cc4423dd992704bda9071f89cdafa))
* **#1584:** publish digest-pinned controller and worker images to GHCR ([#1585](https://github.com/misospace/pr-reviewer-action/issues/1585)) ([92dc445](https://github.com/misospace/pr-reviewer-action/commit/92dc445d79128cbf3b44a3dc250ffec06cbb9877))
* **#1594:** reconcile head-bound CI evidence with required-check completion before verdict ([#1612](https://github.com/misospace/pr-reviewer-action/issues/1612)) ([e04a546](https://github.com/misospace/pr-reviewer-action/commit/e04a546d327267d638ad962e266e76973c69ec09))
* **#1602:** harvest organic review-completion metrics from published markers ([#1611](https://github.com/misospace/pr-reviewer-action/issues/1611)) ([2903b8c](https://github.com/misospace/pr-reviewer-action/commit/2903b8c4fb7d6e14e1edbcbd9581f3b78e999abd))
* **#1678:** serve Gitea on the Forgejo wire family with its own forge identity ([#1681](https://github.com/misospace/pr-reviewer-action/issues/1681)) ([2e68ed8](https://github.com/misospace/pr-reviewer-action/commit/2e68ed8580ad404544b88e427bb05d0807b1833a))
* **#590:** add host-neutral Tangled/Spindle runner ([#1488](https://github.com/misospace/pr-reviewer-action/issues/1488)) ([db12277](https://github.com/misospace/pr-reviewer-action/commit/db122779e695397dccb83bb1507a89f1376d6c70))
* **#591:** add Spindle workflow example and Tangled end-to-end smoke test ([#1494](https://github.com/misospace/pr-reviewer-action/issues/1494)) ([034e649](https://github.com/misospace/pr-reviewer-action/commit/034e649d6f5571e7f10727e5227a75334b11afdd))
* **#733:** executor boundary with local reference backend and OCI worker-image contract ([#1289](https://github.com/misospace/pr-reviewer-action/issues/1289)) ([9032bc3](https://github.com/misospace/pr-reviewer-action/commit/9032bc354628e99984fb3dd33bfcaae2897f9060))
* **#734:** Kubernetes executor — one ephemeral Job per review execution ([#1329](https://github.com/misospace/pr-reviewer-action/issues/1329)) ([c9d920f](https://github.com/misospace/pr-reviewer-action/commit/c9d920fb3d799212862345428bb7e1f1534d27f9))
* **#735:** credential broker and per-review secret scoping ([#1327](https://github.com/misospace/pr-reviewer-action/issues/1327)) ([06cf501](https://github.com/misospace/pr-reviewer-action/commit/06cf501dd8373afa8cb9a2fd90d8d0e465b23a16))
* **#736:** durable control-plane state, PostgreSQL backend, usage provenance, queue compaction ([#1333](https://github.com/misospace/pr-reviewer-action/issues/1333)) ([98f2dfb](https://github.com/misospace/pr-reviewer-action/commit/98f2dfb0adb67eca08d9fd0cf17a861018d01bba))
* **#737:** controller HTTP/admin API — bearer admin auth, bounded metrics, audited mutations ([#1359](https://github.com/misospace/pr-reviewer-action/issues/1359)) ([949a702](https://github.com/misospace/pr-reviewer-action/commit/949a7024096ce63472438dad387d18009eedbcae))
* **#738:** ship self-hosted packaging — images, hardened Helm chart, runbook ([#1435](https://github.com/misospace/pr-reviewer-action/issues/1435)) ([005ad01](https://github.com/misospace/pr-reviewer-action/commit/005ad01e5af3a342418108eca91b3e35d322c1b0))
* **#763:** shared conversational PR follow-up core + forge-capability comment post ([4832986](https://github.com/misospace/pr-reviewer-action/commit/483298678b08953d350aad0e82dfbdde7aa8b069))
* **#764:** optional syntax-aware related-code context stage ([#1321](https://github.com/misospace/pr-reviewer-action/issues/1321)) ([0f6fb83](https://github.com/misospace/pr-reviewer-action/commit/0f6fb83feb95c9384443d450827773a0daa86fc3))
* **#765:** model gateway library with run-scoped budgets and provider-key isolation ([#1360](https://github.com/misospace/pr-reviewer-action/issues/1360)) ([81c3818](https://github.com/misospace/pr-reviewer-action/commit/81c38185554dba3b828894b7bfa03dae18905cec))
* **classifier:** recognize Renovate image/chart updates and consider dependency security risk ([#1342](https://github.com/misospace/pr-reviewer-action/issues/1342)) ([7a37962](https://github.com/misospace/pr-reviewer-action/commit/7a379629c8f8f4c46665d7cd990c75b14fc49b75))
* **config:** namespace/account shared review-policy layer ([#1350](https://github.com/misospace/pr-reviewer-action/issues/1350)) ([#1357](https://github.com/misospace/pr-reviewer-action/issues/1357)) ([8b2dff9](https://github.com/misospace/pr-reviewer-action/commit/8b2dff9dab5306dc8288ed40d618a6a13438b0f0))
* **container:** update image node (24.22.2 → 26.13.0) ([#1461](https://github.com/misospace/pr-reviewer-action/issues/1461)) ([c9777df](https://github.com/misospace/pr-reviewer-action/commit/c9777df3fda1ca67672e5e9d1a509f97aa127b1b))
* **controller:** project per-job GitHub installation tokens into the worker forge-read credential ([#1624](https://github.com/misospace/pr-reviewer-action/issues/1624)) ([#1630](https://github.com/misospace/pr-reviewer-action/issues/1630)) ([f41a89c](https://github.com/misospace/pr-reviewer-action/commit/f41a89cfd2f6c83837e0ce57d9874c5f0c7249a5))
* **controller:** serve the Gitea intake as a first-class instance kind ([#1682](https://github.com/misospace/pr-reviewer-action/issues/1682)) ([#1683](https://github.com/misospace/pr-reviewer-action/issues/1683)) ([4b25f6a](https://github.com/misospace/pr-reviewer-action/commit/4b25f6aaa4a20bdefd51a73f034a0bf883f995ef))
* **dashboard:** optional API-driven operations dashboard on the admin listener ([#742](https://github.com/misospace/pr-reviewer-action/issues/742)) ([#1620](https://github.com/misospace/pr-reviewer-action/issues/1620)) ([ff0a1e4](https://github.com/misospace/pr-reviewer-action/commit/ff0a1e4fb6fcb938ff922e419f2eb1e891522557))
* **deps:** update dependency @types/node (24.19.2 → 26.6.5) ([#1323](https://github.com/misospace/pr-reviewer-action/issues/1323)) ([c7db160](https://github.com/misospace/pr-reviewer-action/commit/c7db160e0be141400a09342b83b9212df2a1c9ec))
* **deps:** update node.js (26.12.1 → v26.13.0) ([#1328](https://github.com/misospace/pr-reviewer-action/issues/1328)) ([af2652b](https://github.com/misospace/pr-reviewer-action/commit/af2652bbd9d7b1562f1d9e7bfcdde305a743dfc9))
* **enforcement:** replace required-check call-ID proof with bounded evidence receipts ([#1657](https://github.com/misospace/pr-reviewer-action/issues/1657)) ([#1665](https://github.com/misospace/pr-reviewer-action/issues/1665)) ([75a4afd](https://github.com/misospace/pr-reviewer-action/commit/75a4afddd22e353bda5b0579bb7451390cb10604))
* **evals:** retained fixtures on real-PR corpus entries for offline context-only replay ([#1609](https://github.com/misospace/pr-reviewer-action/issues/1609)) ([#1613](https://github.com/misospace/pr-reviewer-action/issues/1613)) ([f71960a](https://github.com/misospace/pr-reviewer-action/commit/f71960a23cd40a849cd8d7e1f21340b4989cf8b1))
* **evidence:** deterministic negative evidence against model noise ([#1517](https://github.com/misospace/pr-reviewer-action/issues/1517)) ([#1529](https://github.com/misospace/pr-reviewer-action/issues/1529)) ([fdeaa39](https://github.com/misospace/pr-reviewer-action/commit/fdeaa390df194ae17c290328e0deb48e6e8998ba))
* **model:** [#1655](https://github.com/misospace/pr-reviewer-action/issues/1655) — Anthropic prompt-cache checkpoint on the corpus-only review request ([bd3d926](https://github.com/misospace/pr-reviewer-action/commit/bd3d92668f722b09ae4042cf8bf8c04ff36fa70f))
* **model:** [#1655](https://github.com/misospace/pr-reviewer-action/issues/1655) — Anthropic prompt-cache checkpoint on the corpus-only review request ([627ec1a](https://github.com/misospace/pr-reviewer-action/commit/627ec1af67bb8bba4c7254b6e5464cbfad5de01f))
* **platform:** [#1662](https://github.com/misospace/pr-reviewer-action/issues/1662) paginate the GitHub review-thread listing ([3085770](https://github.com/misospace/pr-reviewer-action/commit/3085770474b49081cef98ec0adc4b6dc3f5d69b5))
* **platform:** [#1662](https://github.com/misospace/pr-reviewer-action/issues/1662) read the whole GitHub review-thread listing ([3fa9e5b](https://github.com/misospace/pr-reviewer-action/commit/3fa9e5bbb027126207b6c3c81a58f75c2c8e0674))
* **release:** route every operational forge read and write through the forge capability ([#1041](https://github.com/misospace/pr-reviewer-action/issues/1041)) ([#1404](https://github.com/misospace/pr-reviewer-action/issues/1404)) ([6a97ba3](https://github.com/misospace/pr-reviewer-action/commit/6a97ba374f61a53b18950fdf7fecc23843e82af2))
* **review:** one authoritative, materiality-aware final review disposition ([#1656](https://github.com/misospace/pr-reviewer-action/issues/1656)) ([1dc819f](https://github.com/misospace/pr-reviewer-action/commit/1dc819f36d9683964ca3526694790b81c3eb9f1f))
* **review:** one authoritative, materiality-aware final review disposition ([#1656](https://github.com/misospace/pr-reviewer-action/issues/1656)) ([5b96ea5](https://github.com/misospace/pr-reviewer-action/commit/5b96ea562fb36de09b4a768a96e98402e75fdf10))
* **review:** reconcile loop evidence settlement with [#1656](https://github.com/misospace/pr-reviewer-action/issues/1656)/[#1657](https://github.com/misospace/pr-reviewer-action/issues/1657)/[#1658](https://github.com/misospace/pr-reviewer-action/issues/1658) ([#1659](https://github.com/misospace/pr-reviewer-action/issues/1659)) ([69c440a](https://github.com/misospace/pr-reviewer-action/commit/69c440a39a9cdc428d9c8a3d119c7774b0aacb6d))
* **review:** require risk-specific counterexample evidence before trusting clean reviews ([#1577](https://github.com/misospace/pr-reviewer-action/issues/1577)) ([#1637](https://github.com/misospace/pr-reviewer-action/issues/1637)) ([f4eca97](https://github.com/misospace/pr-reviewer-action/commit/f4eca97ec9a6a60c0a32e0e48a5643ccc9721795))
* **review:** unify native-loop evidence settlement with final publication completeness ([#1659](https://github.com/misospace/pr-reviewer-action/issues/1659)) ([e434805](https://github.com/misospace/pr-reviewer-action/commit/e43480587d06dca02db9b26fa21f8a17d8be63b0))
* **tools:** bound low-risk native-loop investigation with a deterministic evidence envelope ([#1629](https://github.com/misospace/pr-reviewer-action/issues/1629)) ([#1648](https://github.com/misospace/pr-reviewer-action/issues/1648)) ([3b58825](https://github.com/misospace/pr-reviewer-action/commit/3b58825b0e597cf79a86edb033f2e1ba4538399b))


### Bug Fixes

* **#1250:** align standalone publish CLI inline-findings default ([8183835](https://github.com/misospace/pr-reviewer-action/commit/81838354c00511f89ce60192642e93397ffae27d))
* **#1251:** consolidate inherited fallback tier settings and defaults ([1c34807](https://github.com/misospace/pr-reviewer-action/commit/1c34807e55bd7de381feeb027921caefa1c9f143))
* **#1253:** remove the unreachable REVIEW_CONTEXT_PROFILE smart overrides ([#1324](https://github.com/misospace/pr-reviewer-action/issues/1324)) ([09efb3c](https://github.com/misospace/pr-reviewer-action/commit/09efb3cc8b33ada2d26cec59a24b70ecd4365529))
* **#1260:** pass an allowlisted gitEnv to tool subprocesses, never the stage env ([#1316](https://github.com/misospace/pr-reviewer-action/issues/1316)) ([076724e](https://github.com/misospace/pr-reviewer-action/commit/076724eebd8051efb16ee5e61aac390c2a59aa0b)), closes [#1260](https://github.com/misospace/pr-reviewer-action/issues/1260)
* **#1264:** recognize no-noun input-absence claims in blocker verification ([#1309](https://github.com/misospace/pr-reviewer-action/issues/1309)) ([639cc6d](https://github.com/misospace/pr-reviewer-action/commit/639cc6dab1f17323ab2b1fe172b9316564d511c2))
* **#1269:** rebase triage cap-note boundary fix onto current main ([#1296](https://github.com/misospace/pr-reviewer-action/issues/1296)) ([c1a4968](https://github.com/misospace/pr-reviewer-action/commit/c1a4968dff0a1e907c5a13e316353a090066ce63))
* **#1282:** preserve findings when inline findings review is rejected ([33a10ed](https://github.com/misospace/pr-reviewer-action/commit/33a10edc12059a0c08c3023215bb42a47dcb6a84))
* **#1283:** bound the aggregate published findings summary to the publish size limit ([#1314](https://github.com/misospace/pr-reviewer-action/issues/1314)) ([4978c6d](https://github.com/misospace/pr-reviewer-action/commit/4978c6d6d811ec923364161773b916956420f02a))
* **#1284:** bound the model-controlled path in blocking annotations and the gate summary ([#1315](https://github.com/misospace/pr-reviewer-action/issues/1315)) ([48883cb](https://github.com/misospace/pr-reviewer-action/commit/48883cbfe44e6a1ed7550c6468e6d7c7bdb187c9))
* **#1305:** bound ambiguous primary retry latency; hand off promptly to fallback ([#1306](https://github.com/misospace/pr-reviewer-action/issues/1306)) ([238f8d7](https://github.com/misospace/pr-reviewer-action/commit/238f8d7b04bfb021feddd375816fca79cfadd4e2))
* **#1310:** fail closed when the follow-up PR state cannot be proven ([#1317](https://github.com/misospace/pr-reviewer-action/issues/1317)) ([a29725a](https://github.com/misospace/pr-reviewer-action/commit/a29725a60a8d645f18ee5d724c02219fbc4db7b6))
* **#1312:** distinguish draft uncertainty from PR lookup failure ([#1319](https://github.com/misospace/pr-reviewer-action/issues/1319)) ([05b69ad](https://github.com/misospace/pr-reviewer-action/commit/05b69ad8aeed4aa83f50d39025de1f351661c3e1))
* **#1312:** distinguish draft uncertainty from PR lookup failure ([#1320](https://github.com/misospace/pr-reviewer-action/issues/1320)) ([16850d4](https://github.com/misospace/pr-reviewer-action/commit/16850d49e97bcd445999b4a515b1990608131286))
* **#1322:** constant shape-class queue-snapshot diagnostics + explicit 0600 on the directory-fsync open ([#1374](https://github.com/misospace/pr-reviewer-action/issues/1374)) ([2f6cd98](https://github.com/misospace/pr-reviewer-action/commit/2f6cd9863a24aa11b1115b17db3cac9cae16dad4))
* **#1335:** symlink provenance sample carries the matched token from carried argv ([#1375](https://github.com/misospace/pr-reviewer-action/issues/1375)) ([334ebdf](https://github.com/misospace/pr-reviewer-action/commit/334ebdf891260de17e90eb9aa15e6e62a5a0c152))
* **#1346:** drop generic connective bigrams from requirement subject scope ([#1363](https://github.com/misospace/pr-reviewer-action/issues/1363)) ([8d32c20](https://github.com/misospace/pr-reviewer-action/commit/8d32c20347fc0919788746fcda6b01d4e1b9d777))
* **#1347:** exclude non-predicate text artifacts from the trace shape check ([#1352](https://github.com/misospace/pr-reviewer-action/issues/1352)) ([9516c57](https://github.com/misospace/pr-reviewer-action/commit/9516c575824ef00d05833f240c2abb90b032e5b2))
* **#1354:** exclude parent-relative Markdown navigation links from traversal_literal ([#1365](https://github.com/misospace/pr-reviewer-action/issues/1365)) ([dd9c11e](https://github.com/misospace/pr-reviewer-action/commit/dd9c11e1786e7e2abfa786c830e536f5d4088bd0))
* **#1355:** exclude generic argument lists from the predicate shape ([#1362](https://github.com/misospace/pr-reviewer-action/issues/1362)) ([ddf8c87](https://github.com/misospace/pr-reviewer-action/commit/ddf8c877d08c9407df68f0550926e5402203630b))
* **#1361:** scope gateway budget reservation-id idempotency to the run ([#1376](https://github.com/misospace/pr-reviewer-action/issues/1376)) ([0bb0d13](https://github.com/misospace/pr-reviewer-action/commit/0bb0d134ab1882cc78bc6a4f3179868d9455d956))
* **#1368:** make confidence scorer budgets and reasoning controls model-aware ([#1372](https://github.com/misospace/pr-reviewer-action/issues/1372)) ([fbe6d52](https://github.com/misospace/pr-reviewer-action/commit/fbe6d52b3273039f8360550dc2c274a056885828))
* **#1377:** define tree-cleanup liveness as "can still execute", not "answers kill(0)" ([#1384](https://github.com/misospace/pr-reviewer-action/issues/1384)) ([fa4f820](https://github.com/misospace/pr-reviewer-action/commit/fa4f820e75e30de759aad7da1975d61c7fc3c055))
* **#1381:** review-owned required evidence cannot degrade into non-blocking verification and APPROVE ([#1388](https://github.com/misospace/pr-reviewer-action/issues/1388)) ([aee36ed](https://github.com/misospace/pr-reviewer-action/commit/aee36ed0cd55a01f85e02dbacfd15e2063802739))
* **#1387:** single-source confidence default budgets; calibration projects the budgets runs resolve ([#1408](https://github.com/misospace/pr-reviewer-action/issues/1408)) ([050acb3](https://github.com/misospace/pr-reviewer-action/commit/050acb37a1734f9a84da0c7e12cff657f2e23e3f))
* **#1390:** sweep an orphaned recovered worker's process group before settling it ([#1432](https://github.com/misospace/pr-reviewer-action/issues/1432)) ([8eae1c1](https://github.com/misospace/pr-reviewer-action/commit/8eae1c1efc04053ab65098d16e14ac7a56441448))
* **#1393:** resolve fixture-validation git via PR_REVIEWER_GIT for credential-free offline runs ([#1395](https://github.com/misospace/pr-reviewer-action/issues/1395)) ([b2061d6](https://github.com/misospace/pr-reviewer-action/commit/b2061d6bfbf001cffab093cfae5528a39e80958b))
* **#1396:** unify the required-evidence reservation and dependency-evidence reserve into one enforced obligation window ([#1403](https://github.com/misospace/pr-reviewer-action/issues/1403)) ([24e1ff5](https://github.com/misospace/pr-reviewer-action/commit/24e1ff5d1ee494f313f94c82e30373c835271125))
* **#1397:** concurrent gateway replays join the in-flight call instead of double-dispatching ([#1400](https://github.com/misospace/pr-reviewer-action/issues/1400)) ([58d197a](https://github.com/misospace/pr-reviewer-action/commit/58d197a35a0b6b4936b89a0958efa54e37f017f8))
* **#1398:** emit a resumable findings cursor at the MCP job-scan ceiling ([#1401](https://github.com/misospace/pr-reviewer-action/issues/1401)) ([3d2e286](https://github.com/misospace/pr-reviewer-action/commit/3d2e28611156154ed404f96aa98c5dd7be893816))
* **#1399:** run-addressed MCP policy reads keep the run's historical fingerprint ([#1402](https://github.com/misospace/pr-reviewer-action/issues/1402)) ([d8c0d9f](https://github.com/misospace/pr-reviewer-action/commit/d8c0d9f2c9efb5f3322ebf619fe7719395f24045))
* **#1410:** keep the eval harness credentials out of the argument list ([#1412](https://github.com/misospace/pr-reviewer-action/issues/1412)) ([3201e03](https://github.com/misospace/pr-reviewer-action/commit/3201e0385586286a0ccbec1a2539f5e1eaa7338f))
* **#1413:** keep the semantic judge key out of the process argument list ([#1415](https://github.com/misospace/pr-reviewer-action/issues/1415)) ([671af73](https://github.com/misospace/pr-reviewer-action/commit/671af7320b3b6b16956a7bbb7fb13e3d0755201f))
* **#1414:** keep the judge base-URL userinfo out of reports, errors and requests ([#1416](https://github.com/misospace/pr-reviewer-action/issues/1416)) ([dfd804f](https://github.com/misospace/pr-reviewer-action/commit/dfd804f9fab9ccc945c5b15ada471d356c04e839))
* **#1417:** redact eval-lane endpoint userinfo before it reaches a report ([#1420](https://github.com/misospace/pr-reviewer-action/issues/1420)) ([28783e3](https://github.com/misospace/pr-reviewer-action/commit/28783e3446746d8de14103a98333b07ca8dd26a3))
* **#1424:** bind the calibration artifact to the credential-free endpoint ([#1430](https://github.com/misospace/pr-reviewer-action/issues/1430)) ([765a6db](https://github.com/misospace/pr-reviewer-action/commit/765a6db24199f1cd85d91ca2b7d36bef5cffe10c))
* **#1429:** warn before a path-embedded endpoint credential reaches the shared judge report ([#1436](https://github.com/misospace/pr-reviewer-action/issues/1436)) ([db125f0](https://github.com/misospace/pr-reviewer-action/commit/db125f0f035cb5e2fad54776e26a8a699570a814))
* **#1449:** a present-but-unusable errors ledger also fails closed ([d1c6c82](https://github.com/misospace/pr-reviewer-action/commit/d1c6c8212f09e68da86e4e48dd65a5fec7699c3e))
* **#1449:** an absent errors ledger also fails closed ([60f7106](https://github.com/misospace/pr-reviewer-action/commit/60f7106054b0487bfbdd46d929bb425dc940d571))
* **#1449:** close the review's minor findings on the malformed-coverage gate ([c0136d2](https://github.com/misospace/pr-reviewer-action/commit/c0136d29053117a6b41f2c3483fb18d71507cf2b))
* **#1449:** derived obligations abstain, they never manufacture a block ([981b5ff](https://github.com/misospace/pr-reviewer-action/commit/981b5ff40412079fd0253664caeb6a8a04f88522))
* **#1449:** fail closed on an unusable derived-obligation errors ledger ([5e68e78](https://github.com/misospace/pr-reviewer-action/commit/5e68e787c18cd8c7e84d5c8adb41d3f8ea70485e))
* **#1449:** fail the derived coverage closed on discarded malformed entries ([a72591a](https://github.com/misospace/pr-reviewer-action/commit/a72591abaec68d7a0152bdce35d0e4c8cd90587d))
* **#1449:** use the engine result in the derived counterexample regression ([0010b80](https://github.com/misospace/pr-reviewer-action/commit/0010b80b21c9dd22d16d9ed346f72b01d89ad492))
* **#1456:** keep the action-source asset in place after the node suite runs ([#1458](https://github.com/misospace/pr-reviewer-action/issues/1458)) ([2be4667](https://github.com/misospace/pr-reviewer-action/commit/2be4667f78dead9b639640b648904df876bce3d0))
* **#1465:** carry the configured model identifier verbatim end to end ([#1468](https://github.com/misospace/pr-reviewer-action/issues/1468)) ([464017c](https://github.com/misospace/pr-reviewer-action/commit/464017c210a00ba43b6250a4699e81e345f7c9b7))
* **#1466:** capture Anthropic SSE cache usage and per-round TTFT ([#1471](https://github.com/misospace/pr-reviewer-action/issues/1471)) ([fd44b27](https://github.com/misospace/pr-reviewer-action/commit/fd44b271cd3813eb732d7e39ee9fa783c0fc1e9e))
* **#1472:** make the gate cancellation test independent of machine speed ([#1475](https://github.com/misospace/pr-reviewer-action/issues/1475)) ([90d6b96](https://github.com/misospace/pr-reviewer-action/commit/90d6b9689d975ee8b917dd6f46908031eca1ce28))
* **#1474:** remove the whole endpoint token from the published analysis engine ([#1476](https://github.com/misospace/pr-reviewer-action/issues/1476)) ([43cbb4e](https://github.com/misospace/pr-reviewer-action/commit/43cbb4e5be415bf6eca3ab91759bc6a51702ddb5))
* **#1478:** dedicate the verifier's wire family and token field, and let the canary replay require-dedicated ([aea7d44](https://github.com/misospace/pr-reviewer-action/commit/aea7d44b131773a720e46b3e501e4a39815cb302))
* **#1486:** close forge-capability bypasses in the qualification gate ([e3cec66](https://github.com/misospace/pr-reviewer-action/commit/e3cec66be322aa72ffab6b762d8ac091c6dc4d16))
* **#1486:** fail the qualification dispatch closed on an absent harness and widen the forge-CLI gate ([fbfe4a7](https://github.com/misospace/pr-reviewer-action/commit/fbfe4a77c1c566b0a1140f53315b3e37638fa58e))
* **#1487:** close the review's coverage findings on the page walk ([f802b09](https://github.com/misospace/pr-reviewer-action/commit/f802b09d78a07f651bb613143620e980ca09e241))
* **#1487:** walk a forge list until the forge answers an empty page ([6cdd2e3](https://github.com/misospace/pr-reviewer-action/commit/6cdd2e3c79db8433d42c281973e304080cf66370))
* **#1487:** walk a forge list until the forge answers an empty page ([84f6bf7](https://github.com/misospace/pr-reviewer-action/commit/84f6bf7b543a7dd76de7684ad02b0555d5f4dca1))
* **#1502:** make trace repair validation-aware — resolve-aware fallback and one validator-feedback retry ([#1566](https://github.com/misospace/pr-reviewer-action/issues/1566)) ([62ee2ef](https://github.com/misospace/pr-reviewer-action/commit/62ee2ef4be6c7320ee5b514ee3a9fc176aa69338))
* **#1504:** make standalone requirement-trace repair a context-rich bounded fallback ([b60a52c](https://github.com/misospace/pr-reviewer-action/commit/b60a52c402083265c67e73756a57221e61b93e78))
* **#1504:** make standalone requirement-trace repair a context-rich bounded fallback ([926220e](https://github.com/misospace/pr-reviewer-action/commit/926220eacd590ef12cec87288dda5af881486c23))
* **#1504:** repair rides the owning lane's stream and digests the authoritative harness evidence ([2f5b165](https://github.com/misospace/pr-reviewer-action/commit/2f5b16517b53cc8ea349d1e8518f0dc4eb17b685))
* **#1507:** the tool harness speaks the resolved review lane's transport ([#1513](https://github.com/misospace/pr-reviewer-action/issues/1513)) ([22dfa81](https://github.com/misospace/pr-reviewer-action/commit/22dfa814dee57267c031ab5610bd2d9fd380de41)), closes [#1507](https://github.com/misospace/pr-reviewer-action/issues/1507)
* **#1520:** hand the reviewed run-dir diff to the publish step on every platform ([#1523](https://github.com/misospace/pr-reviewer-action/issues/1523)) ([ec214d2](https://github.com/misospace/pr-reviewer-action/commit/ec214d225441c61f8a6d54ae99089977dc199384))
* **#1531:** resolve relative evidence-providers-file paths against the reviewed workspace ([e7b7974](https://github.com/misospace/pr-reviewer-action/commit/e7b797463aff223d9a5cc4a982ed4a8ea9b10713))
* **#1531:** resolve relative evidence-providers-file paths against the reviewed workspace ([c2f1b6f](https://github.com/misospace/pr-reviewer-action/commit/c2f1b6f9d9ae0e53f971e8c71f71afabe05e9d42))
* **#1532:** run evidence-provider commands in the reviewed workspace ([#1534](https://github.com/misospace/pr-reviewer-action/issues/1534)) ([0ec4802](https://github.com/misospace/pr-reviewer-action/commit/0ec4802c999a3cc8cd1352b3094a5d00326bbaf6))
* **#1535:** keep sweep-failure reporting throw-free and bound the fake PATCH settle ([709f9ac](https://github.com/misospace/pr-reviewer-action/commit/709f9ac34d50bce600526c6990814883f1d9404b))
* **#1535:** serialize credential-store sweeper passes so a slow PATCH cannot replay the ownerReference bind ([5604289](https://github.com/misospace/pr-reviewer-action/commit/5604289f9cbad94d46ba3d280b27f4253c73369e))
* **#1535:** serialize credential-store sweeper passes so a slow PATCH cannot replay the ownerReference bind ([99495e0](https://github.com/misospace/pr-reviewer-action/commit/99495e02632e0610a8d795c81ef6ad56bc17cb82))
* **#1537:** carry the merge-gating members into the standalone publish path ([#1544](https://github.com/misospace/pr-reviewer-action/issues/1544)) ([8ccbe94](https://github.com/misospace/pr-reviewer-action/commit/8ccbe9460a93f04fd7380fb7d5aecf347bcfad61))
* **#1542:** cross-check the bundle's findings counters against the findings list ([#1548](https://github.com/misospace/pr-reviewer-action/issues/1548)) ([7dcae63](https://github.com/misospace/pr-reviewer-action/commit/7dcae630325857ad2fda2288942d97078793def3))
* **#1547:** refuse a handoff whose item counters claim a false truncation ([#1550](https://github.com/misospace/pr-reviewer-action/issues/1550)) ([07b0721](https://github.com/misospace/pr-reviewer-action/commit/07b072139826bec1f3c93efcd5035bd4cd7d5b91))
* **#1552:** close zero-tool-call trace-repair stalls and repair present-but-unverifiable rows ([#1555](https://github.com/misospace/pr-reviewer-action/issues/1555)) ([680a640](https://github.com/misospace/pr-reviewer-action/commit/680a6408564c3f32517c9fa155c2d9feeb6c59b9))
* **#1554:** bound the published review body to the forge's comment ceiling ([#1556](https://github.com/misospace/pr-reviewer-action/issues/1556)) ([eb003fa](https://github.com/misospace/pr-reviewer-action/commit/eb003fa7a1e619e110523ec54027aee27da5c3ed))
* **#1557:** fail closed when the published body has nothing trimmable ([#1562](https://github.com/misospace/pr-reviewer-action/issues/1562)) ([eaafa42](https://github.com/misospace/pr-reviewer-action/commit/eaafa4228cadee47b447a87b6a357dbbf2879cfa))
* **#1558:** bound the controller forge-capability bundle comment under the forge comment ceiling ([#1559](https://github.com/misospace/pr-reviewer-action/issues/1559)) ([bdbe22c](https://github.com/misospace/pr-reviewer-action/commit/bdbe22c47112a2556b87b047a910ca308b0341ed))
* **#1560:** settle execution-envelope publication refusals terminally ([#1564](https://github.com/misospace/pr-reviewer-action/issues/1564)) ([6c4599b](https://github.com/misospace/pr-reviewer-action/commit/6c4599b1de8c2afbdb00d1f5e87a7a760d022ad6))
* **#1561:** settle a persisted record failing the current validator terminally on replay ([#1567](https://github.com/misospace/pr-reviewer-action/issues/1567)) ([ee24b2d](https://github.com/misospace/pr-reviewer-action/commit/ee24b2db8d2b770e65f4bc050d9f3c846e06075d))
* **#1568:** deduplicate the repeated module bullets in the code map ([#1573](https://github.com/misospace/pr-reviewer-action/issues/1573)) ([6e92c67](https://github.com/misospace/pr-reviewer-action/commit/6e92c6704d84336dbc815c8bd38681a81b30b6e8))
* **#1575:** expose final bounded trace-rejection codes in organic reviews ([#1578](https://github.com/misospace/pr-reviewer-action/issues/1578)) ([04c1214](https://github.com/misospace/pr-reviewer-action/commit/04c1214488f616670c56a519281e6d4980d0446e))
* **#1581:** convert a throwing createReview in submitNativeReview into a fellBack failure record ([#1582](https://github.com/misospace/pr-reviewer-action/issues/1582)) ([9f6a577](https://github.com/misospace/pr-reviewer-action/commit/9f6a5770442cfcb10790acfc2ea678e7dae2d9a6))
* **#1606:** report a tool-harness run whose every tool call failed ([#1643](https://github.com/misospace/pr-reviewer-action/issues/1643)) ([00bafa3](https://github.com/misospace/pr-reviewer-action/commit/00bafa3aef7226349a63d61a2afc2d7764439813))
* **#1691:** make Tangled managed-review publication idempotent under concurrent runs ([#1697](https://github.com/misospace/pr-reviewer-action/issues/1697)) ([a789eb6](https://github.com/misospace/pr-reviewer-action/commit/a789eb68361070d454f45fae2fd7711045db3853))
* **#739:** make the Kubernetes executor's shared-claim files cross the controller/worker uid boundary ([#1633](https://github.com/misospace/pr-reviewer-action/issues/1633)) ([6ff4887](https://github.com/misospace/pr-reviewer-action/commit/6ff48870a69adf61d55df7443163c96f13b4daaa))
* **classification:** [#1653](https://github.com/misospace/pr-reviewer-action/issues/1653) recognize the relative-link self-location loop ([5803457](https://github.com/misospace/pr-reviewer-action/commit/580345721bf3e3432168f6bfb47ad9d88d14849c))
* **classification:** fail digest-only and lockfile-triage only-claims closed on a capped file list ([#1699](https://github.com/misospace/pr-reviewer-action/issues/1699)) ([db8369a](https://github.com/misospace/pr-reviewer-action/commit/db8369af2cde46e81ef5a38e788b334985a9ada7))
* **classification:** hasVersionBump JSON check only fires on added/removed lines ([#1700](https://github.com/misospace/pr-reviewer-action/issues/1700)) ([e9a60c8](https://github.com/misospace/pr-reviewer-action/commit/e9a60c80186c8c7727241699881fada61bce412e))
* **classification:** keep version-bump matching on one diff line ([#1701](https://github.com/misospace/pr-reviewer-action/issues/1701)) ([e007555](https://github.com/misospace/pr-reviewer-action/commit/e00755515cd5bfe5a20e2be3accfc5b96f1b8501))
* **classification:** quoted diagnostics fire `symlink_sensitive` ([#1334](https://github.com/misospace/pr-reviewer-action/issues/1334)) ([d376f48](https://github.com/misospace/pr-reviewer-action/commit/d376f48fd1d12064225a8c0c961f815d039fdf48))
* **classification:** recognize the one-line DIR join resolver ([#1671](https://github.com/misospace/pr-reviewer-action/issues/1671)) ([#1673](https://github.com/misospace/pr-reviewer-action/issues/1673)) ([8dc2935](https://github.com/misospace/pr-reviewer-action/commit/8dc2935586e881a1ad7cb555c5fc41f2d0859151))
* **classification:** recognize the relative-link self-location loop ([#1653](https://github.com/misospace/pr-reviewer-action/issues/1653)) ([7fd82f9](https://github.com/misospace/pr-reviewer-action/commit/7fd82f9a548c865094090839abe75a58b119c9bd))
* **confidence:** inherit dogfood transport from primary gateway ([#1491](https://github.com/misospace/pr-reviewer-action/issues/1491)) ([171b932](https://github.com/misospace/pr-reviewer-action/commit/171b932ac22c523d26fc5897bd810a3cc47d970e))
* **confidence:** require a dedicated verifier model under require-dedicated isolation ([a2526c5](https://github.com/misospace/pr-reviewer-action/commit/a2526c5e76d57e91a0fec221d09260cc6b387c21))
* **context:** note the shared git-probe home in the module header and validate the caller-supplied output cap ([58630ec](https://github.com/misospace/pr-reviewer-action/commit/58630ec5726c506eabc4c1c2a0228a89c8bf70fc))
* **dashboard:** pin the CSP style hash instead of allowing inline styles ([#1641](https://github.com/misospace/pr-reviewer-action/issues/1641)) ([#1646](https://github.com/misospace/pr-reviewer-action/issues/1646)) ([ec3c52c](https://github.com/misospace/pr-reviewer-action/commit/ec3c52cbad7e5f4db90d45d3137058da6544091d))
* **deps:** update dependency @types/node (26.6.5 → 26.6.6) ([#1330](https://github.com/misospace/pr-reviewer-action/issues/1330)) ([5451522](https://github.com/misospace/pr-reviewer-action/commit/5451522dc11a07ce2a8aaf7eb8a66ee6bce9fd00))
* **deps:** update dependency astro (7.4.10 → 7.4.11) ([88178bb](https://github.com/misospace/pr-reviewer-action/commit/88178bbab544c7724df154df67ac9b23b6e6d20b))
* **deps:** update dependency astro (7.4.11 → 7.4.12) ([#1667](https://github.com/misospace/pr-reviewer-action/issues/1667)) ([6134db2](https://github.com/misospace/pr-reviewer-action/commit/6134db2efa9d067fe9344d81a8f9a61809242d6e))
* **deps:** update dependency astro (7.4.2 → 7.4.3) ([#1326](https://github.com/misospace/pr-reviewer-action/issues/1326)) ([87377ee](https://github.com/misospace/pr-reviewer-action/commit/87377eea38c76d8232f93598c22ff5afad4cee09))
* **deps:** update dependency astro (7.4.3 → 7.4.4) ([#1332](https://github.com/misospace/pr-reviewer-action/issues/1332)) ([bfd39c9](https://github.com/misospace/pr-reviewer-action/commit/bfd39c93648f37005060b0d08ab79b9131d595a8))
* **deps:** update dependency astro (7.4.4 → 7.4.5) ([#1427](https://github.com/misospace/pr-reviewer-action/issues/1427)) ([990662d](https://github.com/misospace/pr-reviewer-action/commit/990662d3c21ec9bc2dccb4a718dbef84f8f7838f))
* **deps:** update dependency astro (7.4.5 → 7.4.6) ([#1511](https://github.com/misospace/pr-reviewer-action/issues/1511)) ([ea36b3e](https://github.com/misospace/pr-reviewer-action/commit/ea36b3e407431ecf3d66cf5fdb6d4c31ebeb21e4))
* **deps:** update dependency astro (7.4.6 → 7.4.7) ([#1514](https://github.com/misospace/pr-reviewer-action/issues/1514)) ([90957c9](https://github.com/misospace/pr-reviewer-action/commit/90957c9ebecc8b8a90e5ab80ffcf4a1d2fff3921))
* **deps:** update dependency astro (7.4.7 → 7.4.8) ([#1583](https://github.com/misospace/pr-reviewer-action/issues/1583)) ([922ae02](https://github.com/misospace/pr-reviewer-action/commit/922ae02388789b25e3bb3823adb5076036477e6f))
* **deps:** update dependency astro (7.4.8 → 7.4.9) ([#1607](https://github.com/misospace/pr-reviewer-action/issues/1607)) ([0edca3d](https://github.com/misospace/pr-reviewer-action/commit/0edca3db8a487d4860cd706130a3f0d54640b478))
* **deps:** update dependency astro (7.4.9 → 7.4.10) ([#1610](https://github.com/misospace/pr-reviewer-action/issues/1610)) ([4170c02](https://github.com/misospace/pr-reviewer-action/commit/4170c028e7794aade76f85572669c4b38bf51fcf))
* **deps:** update node.js (26.13.0 → v26.13.1) ([#1622](https://github.com/misospace/pr-reviewer-action/issues/1622)) ([27daff3](https://github.com/misospace/pr-reviewer-action/commit/27daff3a9143ff4b08ce9810902bfc5551117cb1))
* **disposition:** enforce the complete kind-to-native-event mapping in the disposition parser ([b47b88d](https://github.com/misospace/pr-reviewer-action/commit/b47b88db23152abfd8c7214f1067843101e449f4)), closes [#1656](https://github.com/misospace/pr-reviewer-action/issues/1656)
* **enforcement:** consume the verdict wire vocabulary in the requirement trace ([#1660](https://github.com/misospace/pr-reviewer-action/issues/1660)) ([678351f](https://github.com/misospace/pr-reviewer-action/commit/678351fdf44c0f2c3d8e43c136d6f23913f1149b))
* **enforcement:** reconcile carried review threads against the live listing before settlement ([#1645](https://github.com/misospace/pr-reviewer-action/issues/1645)) ([66708d4](https://github.com/misospace/pr-reviewer-action/commit/66708d4f03f9991920537ac5783813023998944c))
* **enforcement:** reject control-character wire refs at the parse door ([#1660](https://github.com/misospace/pr-reviewer-action/issues/1660)) ([2b591b9](https://github.com/misospace/pr-reviewer-action/commit/2b591b96c70bd2e6497fd27ea1917caf2d0f9029))
* **enforcement:** scope standards requirements by affected boundary, not quoted vocabulary ([#1600](https://github.com/misospace/pr-reviewer-action/issues/1600)) ([#1619](https://github.com/misospace/pr-reviewer-action/issues/1619)) ([4e36622](https://github.com/misospace/pr-reviewer-action/commit/4e36622754d8f45c90d27d0c0e74d83d91c9ac58))
* **enforcement:** uniform additive-precedence on non-code rows + review coverage ([#1660](https://github.com/misospace/pr-reviewer-action/issues/1660)) ([a370cd2](https://github.com/misospace/pr-reviewer-action/commit/a370cd2746ac39865dc2d8538b756b931f3bd8c4))
* **executor:** fail closed when the engine reports no verified head ([#1500](https://github.com/misospace/pr-reviewer-action/issues/1500)) ([#1512](https://github.com/misospace/pr-reviewer-action/issues/1512)) ([71c897f](https://github.com/misospace/pr-reviewer-action/commit/71c897fd9d047e84d8fc3057806d1b7b4e3679a4))
* **executor:** refuse to 409-replace a foreign Secret at the credential name ([#1510](https://github.com/misospace/pr-reviewer-action/issues/1510)) ([c4d518c](https://github.com/misospace/pr-reviewer-action/commit/c4d518c2881d595bf4e5f39c7472416b42d3dbbe)), closes [#1499](https://github.com/misospace/pr-reviewer-action/issues/1499)
* **model:** [#1655](https://github.com/misospace/pr-reviewer-action/issues/1655) review — carry the cache checkpoint only where a lane can degrade it ([0a19e2f](https://github.com/misospace/pr-reviewer-action/commit/0a19e2f22d7e5f9baf9175066dcab62f6478bbf2))
* **model:** [#1655](https://github.com/misospace/pr-reviewer-action/issues/1655) review — correct the cache-reuse rationale, type the checkpoint, degrade a rejecting 400 ([25b42d8](https://github.com/misospace/pr-reviewer-action/commit/25b42d86ec224aca33916995af8a329f3e9da550))
* **model:** [#1655](https://github.com/misospace/pr-reviewer-action/issues/1655) review — degrade a 415/422 checkpoint rejection, not only a 400 ([064e2bc](https://github.com/misospace/pr-reviewer-action/commit/064e2bc5bf994964f5e37b85ebf63893b6507da1))
* **model:** [#1655](https://github.com/misospace/pr-reviewer-action/issues/1655) review — persist the degraded request when the checkpoint strip recovers ([bda94ef](https://github.com/misospace/pr-reviewer-action/commit/bda94eff75b6ba6d04cc0a97ec6d50c310146502))
* **model:** [#1655](https://github.com/misospace/pr-reviewer-action/issues/1655) review — widen AnthropicWireBody.system to the checkpointed block shape ([655f50b](https://github.com/misospace/pr-reviewer-action/commit/655f50bbcf310a660eaaff4eead47c449b907b07))
* **native_loop:** preserve required investigation gaps when verdict turn fails after deadline ([#1340](https://github.com/misospace/pr-reviewer-action/issues/1340)) ([8d11823](https://github.com/misospace/pr-reviewer-action/commit/8d1182370a6ff667d573b5d7396fadf3b4a1a57f))
* **native_loop:** reserve wall-clock for the closing verdict and harden retry payload ([#1464](https://github.com/misospace/pr-reviewer-action/issues/1464)) ([#1467](https://github.com/misospace/pr-reviewer-action/issues/1467)) ([87a0c7b](https://github.com/misospace/pr-reviewer-action/commit/87a0c7b239f07fff261ca6e742806cf870b1a175))
* **platform:** let a review-thread listing declare itself incomplete ([#1645](https://github.com/misospace/pr-reviewer-action/issues/1645)) ([bde8658](https://github.com/misospace/pr-reviewer-action/commit/bde86586a871214423e1ccbc1c00b5e342392137))
* **platform:** name the cause in the [#1312](https://github.com/misospace/pr-reviewer-action/issues/1312) fail-closed PR-lookup error ([#1341](https://github.com/misospace/pr-reviewer-action/issues/1341)) ([#1358](https://github.com/misospace/pr-reviewer-action/issues/1358)) ([462efb6](https://github.com/misospace/pr-reviewer-action/commit/462efb6692090086e54e884f10d6f368de9fb2f6))
* **precheck:** carry scorer implementation identity separately from build provenance ([#1463](https://github.com/misospace/pr-reviewer-action/issues/1463)) ([001756c](https://github.com/misospace/pr-reviewer-action/commit/001756c1b4bdb21452f60628d7e39d4d8b582efa))
* **precheck:** keep the confidence family in the config hash when require-dedicated has no model ([d3e126b](https://github.com/misospace/pr-reviewer-action/commit/d3e126b190fa7f27bd158fa1b06cc7655329427a))
* **precheck:** never hash the dogfood head sha into the stale-review config fingerprint ([#1463](https://github.com/misospace/pr-reviewer-action/issues/1463)) ([3b224f8](https://github.com/misospace/pr-reviewer-action/commit/3b224f851a7721d92161922fa49a722751b2a321))
* **precheck:** never hash the dogfood head sha into the stale-review config fingerprint ([#1463](https://github.com/misospace/pr-reviewer-action/issues/1463)) ([83b8f22](https://github.com/misospace/pr-reviewer-action/commit/83b8f2233a13440234c1eba3536b94cb438fb39e))
* **publish:** keep an `@` inside a model identifier out of the published analysis engine ([#1469](https://github.com/misospace/pr-reviewer-action/issues/1469)) ([#1470](https://github.com/misospace/pr-reviewer-action/issues/1470)) ([9fe09d9](https://github.com/misospace/pr-reviewer-action/commit/9fe09d9156bfcd805e285c9aa0d49565fe591d53))
* **publish:** make the published recommendation agree with the validated machine disposition ([#1596](https://github.com/misospace/pr-reviewer-action/issues/1596)) ([#1639](https://github.com/misospace/pr-reviewer-action/issues/1639)) ([9ac5461](https://github.com/misospace/pr-reviewer-action/commit/9ac546188ce68e3fddce694f02a306d809c2cb30))
* **release:** synchronize version-bound deployment files ([#1686](https://github.com/misospace/pr-reviewer-action/issues/1686)) ([1f4b736](https://github.com/misospace/pr-reviewer-action/commit/1f4b736a1c414b9b329fe99d700579634160cf2c))
* **review:** [#1656](https://github.com/misospace/pr-reviewer-action/issues/1656) round-3 — model unmet is not proof, diagnostic-only count floor, zero-evidence record consumed ([8ab8113](https://github.com/misospace/pr-reviewer-action/commit/8ab81133ec4df64f15d0d2618313306c5641ec11))
* **review:** bind required-check satisfaction to cited tool evidence ([#1627](https://github.com/misospace/pr-reviewer-action/issues/1627)) ([#1634](https://github.com/misospace/pr-reviewer-action/issues/1634)) ([85c5d1c](https://github.com/misospace/pr-reviewer-action/commit/85c5d1cd71488eab0b0615c691892917a5c0fe32))
* **review:** compact at 75% of the declared window and never touch the newest tool results ([#1635](https://github.com/misospace/pr-reviewer-action/issues/1635)) ([#1638](https://github.com/misospace/pr-reviewer-action/issues/1638)) ([d2c2eee](https://github.com/misospace/pr-reviewer-action/commit/d2c2eee3278f124efd80fba3185acfb5998f5f35))
* **review:** converge approval on the wire vocabulary the verdict can actually emit ([#1660](https://github.com/misospace/pr-reviewer-action/issues/1660)) ([607c410](https://github.com/misospace/pr-reviewer-action/commit/607c410739dd01c81a7911eb0605427de941206e))
* **review:** disclose unanswered material questions to the final disposition ([#1659](https://github.com/misospace/pr-reviewer-action/issues/1659) review round 3) ([e04bf21](https://github.com/misospace/pr-reviewer-action/commit/e04bf21c8accfdbd76c015a9d827fcd0c1573b6f))
* **review:** fail over the native evidence loop to the fallback lane ([#1598](https://github.com/misospace/pr-reviewer-action/issues/1598)) ([#1604](https://github.com/misospace/pr-reviewer-action/issues/1604)) ([6c7ac6b](https://github.com/misospace/pr-reviewer-action/commit/6c7ac6b87227914a1c2e3f8b29bc0db5c23a9011))
* **review:** five focused [#1656](https://github.com/misospace/pr-reviewer-action/issues/1656) review fixes — verdict-not-proof, no lexical materiality, transitional unknowns, fail-closed artifact, disposition-gated CI ([e656e81](https://github.com/misospace/pr-reviewer-action/commit/e656e817d02c9e7ba682aefa0ba090e0c8a6e2ee))
* **review:** honor evidence-code polarity and corrupt-record presence ([#1659](https://github.com/misospace/pr-reviewer-action/issues/1659) review round 2) ([4ac8cd6](https://github.com/misospace/pr-reviewer-action/commit/4ac8cd64d8a7e3d19800d83ce8aa026c8c26a22a))
* **review:** keep non-gating rows out of the material settlement veto ([#1659](https://github.com/misospace/pr-reviewer-action/issues/1659) review round 4) ([abdc31a](https://github.com/misospace/pr-reviewer-action/commit/abdc31a456c72b88bccd77ce0d5a9653734742b6))
* **review:** make streamed native-loop failure recovery attributable and bounded per attempt ([#1628](https://github.com/misospace/pr-reviewer-action/issues/1628)) ([#1632](https://github.com/misospace/pr-reviewer-action/issues/1632)) ([398076e](https://github.com/misospace/pr-reviewer-action/commit/398076e10f15b0596359cfa08d1f760188159900))
* **review:** reconcile carried review threads against the live listing before settlement ([#1645](https://github.com/misospace/pr-reviewer-action/issues/1645)) ([3f249fb](https://github.com/misospace/pr-reviewer-action/commit/3f249fb75247923ed98e5354832148849aae676c))
* **review:** reconcile golden replays and enforcement fixtures with the [#1656](https://github.com/misospace/pr-reviewer-action/issues/1656) contract ([48f80c0](https://github.com/misospace/pr-reviewer-action/commit/48f80c0a94069396e68cc9ac156b76a3efadca6b))
* **review:** reconcile settlement semantics post-verdict ([#1659](https://github.com/misospace/pr-reviewer-action/issues/1659) review round) ([8112384](https://github.com/misospace/pr-reviewer-action/commit/8112384d06df87f61958bfbd0cc09b7091c1a2ac))
* **review:** require current-head authority for carried bot threads ([#1663](https://github.com/misospace/pr-reviewer-action/issues/1663)) ([#1676](https://github.com/misospace/pr-reviewer-action/issues/1676)) ([66a280a](https://github.com/misospace/pr-reviewer-action/commit/66a280ad9539888653f197b12feb25963065f0f1))
* **review:** restrict dependency-question ownership to must_check rows ([#1659](https://github.com/misospace/pr-reviewer-action/issues/1659) review round 5) ([c49f5fc](https://github.com/misospace/pr-reviewer-action/commit/c49f5fc6929bfa1c7f9705c0ed10db94282c8cd0))
* **review:** scope lockfile-only dependency evidence to material risk ([#1595](https://github.com/misospace/pr-reviewer-action/issues/1595)) ([#1618](https://github.com/misospace/pr-reviewer-action/issues/1618)) ([d243bff](https://github.com/misospace/pr-reviewer-action/commit/d243bff65b9219259f3d009aee4d6342a895e3d6))
* **review:** semantic-adequacy coverage instructions + consistent additive precedence ([#1660](https://github.com/misospace/pr-reviewer-action/issues/1660)) ([2f9389f](https://github.com/misospace/pr-reviewer-action/commit/2f9389f8375f9af0f05915305c4feeaf6f1f631a))
* **routing:** refuse an api-format outside the wire vocabulary ([#1493](https://github.com/misospace/pr-reviewer-action/issues/1493)) ([#1508](https://github.com/misospace/pr-reviewer-action/issues/1508)) ([8ca7061](https://github.com/misospace/pr-reviewer-action/commit/8ca706144a37a67fa333412a50f0169551429ede))
* **tangled:** fail fast before review when publishing lacks knot config ([#1692](https://github.com/misospace/pr-reviewer-action/issues/1692)) ([#1696](https://github.com/misospace/pr-reviewer-action/issues/1696)) ([53e555b](https://github.com/misospace/pr-reviewer-action/commit/53e555b7d762fb2f2cc09b133bf1d093b89cf1e9))
* **tangled:** wire the round-diff chain into the stock adapter so a real run completes ([#1690](https://github.com/misospace/pr-reviewer-action/issues/1690)) ([#1695](https://github.com/misospace/pr-reviewer-action/issues/1695)) ([dfd2e89](https://github.com/misospace/pr-reviewer-action/commit/dfd2e89ba7c3db9808bb16affdbd38dba3598bf6))
* **tools:** replace the full-verdict trace refresh with trace-only repair ([#1503](https://github.com/misospace/pr-reviewer-action/issues/1503)) ([#1524](https://github.com/misospace/pr-reviewer-action/issues/1524)) ([c76259e](https://github.com/misospace/pr-reviewer-action/commit/c76259e5a71ada7d21c85850bbc3042617a38256))
* **tools:** retry a transient non-streamed closing verdict once ([#1687](https://github.com/misospace/pr-reviewer-action/issues/1687)) ([#1688](https://github.com/misospace/pr-reviewer-action/issues/1688)) ([3ee3b4f](https://github.com/misospace/pr-reviewer-action/commit/3ee3b4f10993cde24097e4d7e2e3eeef130d5f47))
* **tools:** settle executed tool-call telemetry across artifact, marker, and summary ([#1597](https://github.com/misospace/pr-reviewer-action/issues/1597)) ([#1614](https://github.com/misospace/pr-reviewer-action/issues/1614)) ([cd74322](https://github.com/misospace/pr-reviewer-action/commit/cd743228d25351b98b86afd8b42c4ebbf9f868b7))
* **transport:** recognize MiniMax token-plan "has been reached" wording ([#1599](https://github.com/misospace/pr-reviewer-action/issues/1599)) ([#1605](https://github.com/misospace/pr-reviewer-action/issues/1605)) ([1c585c6](https://github.com/misospace/pr-reviewer-action/commit/1c585c625e3f23d78b50fef0635b2ecbe83ea27e))
* **trust:** never certify APPROVE from an incomplete review ([#1492](https://github.com/misospace/pr-reviewer-action/issues/1492)) ([9fef855](https://github.com/misospace/pr-reviewer-action/commit/9fef8558d39e1d8a57a63ebe29a1b0fdab0154f7))


### Chores

* **#1252:** remove obsolete v2 keyword escalation and required-check matching ([#1304](https://github.com/misospace/pr-reviewer-action/issues/1304)) ([6d80de9](https://github.com/misospace/pr-reviewer-action/commit/6d80de9f409fa3f2ae792d774f3f80d52556686a))
* **#1254:** make re-review label cleanup fail-safe at the publish call site ([#1311](https://github.com/misospace/pr-reviewer-action/issues/1311)) ([17b8bae](https://github.com/misospace/pr-reviewer-action/commit/17b8bae11e8d6a130f7df6044d67c3855ba9b37f))
* **#1486:** wire the self-hosted qualification harness into CI and document it ([18555e6](https://github.com/misospace/pr-reviewer-action/commit/18555e661fc2295f12339b76fec1f396c17fda6e))
* **#1486:** wire the self-hosted qualification harness into CI and document it ([e4c8d50](https://github.com/misospace/pr-reviewer-action/commit/e4c8d50ebc57d0f4bd3ae3b636bf05fb7452503e))
* **#1569:** consolidate the forge comment ceiling into one shared constant ([#1572](https://github.com/misospace/pr-reviewer-action/issues/1572)) ([c51f627](https://github.com/misospace/pr-reviewer-action/commit/c51f627b69c4fc103265b6dc912916d544337606))
* **chart:** expose PR_REVIEWER_ADMIN_DASHBOARD as controller.admin.dashboard ([#1621](https://github.com/misospace/pr-reviewer-action/issues/1621)) ([#1626](https://github.com/misospace/pr-reviewer-action/issues/1626)) ([effb42b](https://github.com/misospace/pr-reviewer-action/commit/effb42b98d989bedcdc57a611b7ef191b26ad26c))
* **container:** update image node (5adad64 → e6bedef) ([#1675](https://github.com/misospace/pr-reviewer-action/issues/1675)) ([bce1592](https://github.com/misospace/pr-reviewer-action/commit/bce1592ed94b6e2db1089463f76879129285c3f5))
* **deps:** lock file maintenance ([#1292](https://github.com/misospace/pr-reviewer-action/issues/1292)) ([88d7334](https://github.com/misospace/pr-reviewer-action/commit/88d733457d49cecd98fbc023f29bbb1c8d198d3b))
* **deps:** lock file maintenance ([#1411](https://github.com/misospace/pr-reviewer-action/issues/1411)) ([cf26fbd](https://github.com/misospace/pr-reviewer-action/commit/cf26fbdf8677af01041bd242ca467b709f162b47))
* **deps:** lock file maintenance ([#1579](https://github.com/misospace/pr-reviewer-action/issues/1579)) ([0d4805f](https://github.com/misospace/pr-reviewer-action/commit/0d4805f7c0bac46d93a1b1f58ba3dace7c7df11f))
* **deps:** lock file maintenance ([#1685](https://github.com/misospace/pr-reviewer-action/issues/1685)) ([75d70d7](https://github.com/misospace/pr-reviewer-action/commit/75d70d7f75358ccadee0d998457a8c9082bd4b0d))
* **test:** drop the orphaned `weird dir/` change-anchor fixture ([#1680](https://github.com/misospace/pr-reviewer-action/issues/1680)) ([5213e22](https://github.com/misospace/pr-reviewer-action/commit/5213e2241d73eaffd34280359c7f66adf2cb9c66)), closes [#1679](https://github.com/misospace/pr-reviewer-action/issues/1679)


### Documentation

* **#1256:** document fallback corpus re-truncation 120k-byte cap ([#1308](https://github.com/misospace/pr-reviewer-action/issues/1308)) ([6d3e832](https://github.com/misospace/pr-reviewer-action/commit/6d3e83202779bee86da61c83938daa542533467e))
* **#1478:** pin the verifier model-dedication note, wire-path test, and first isolation receipt ([62a1595](https://github.com/misospace/pr-reviewer-action/commit/62a1595cbd9238c4fcdab11037ee67fa84c1aec0))
* **#1497:** replace stale forgeApiUrl limit with the [#1496](https://github.com/misospace/pr-reviewer-action/issues/1496) model-config limit ([#1498](https://github.com/misospace/pr-reviewer-action/issues/1498)) ([731e8fb](https://github.com/misospace/pr-reviewer-action/commit/731e8fba435aa7cb9fafb6f1224c33f3ab0b9b84))
* **#1640:** correct stale "not yet wired" claims — change-anchors and controller libraries are live ([#1642](https://github.com/misospace/pr-reviewer-action/issues/1642)) ([5d6dec5](https://github.com/misospace/pr-reviewer-action/commit/5d6dec58f38feb12f71c11ba59d3509f901d2929))
* **architecture:** decide the [#1028](https://github.com/misospace/pr-reviewer-action/issues/1028) preflight/doctor surface and decompose the epic ([#1615](https://github.com/misospace/pr-reviewer-action/issues/1615)) ([dcdaf66](https://github.com/misospace/pr-reviewer-action/commit/dcdaf66831f88610fd76c15ddfb25d1de4c93723))
* **audits:** reliability architecture audit against the [#1636](https://github.com/misospace/pr-reviewer-action/issues/1636) contract (2026-11-12) ([86ac7f0](https://github.com/misospace/pr-reviewer-action/commit/86ac7f00cc551477ea2f745ebdf63ec5815b4410))
* **audits:** reliability architecture audit against the [#1636](https://github.com/misospace/pr-reviewer-action/issues/1636) contract (2026-11-12) ([f586ee4](https://github.com/misospace/pr-reviewer-action/commit/f586ee4ca391c4a75c2efde1c0ee11dcbd36ac15))
* **audits:** reshape the reliability audit into a dated superseded snapshot ([50b6b19](https://github.com/misospace/pr-reviewer-action/commit/50b6b1928395a79675c94e542c7f44718d0bd0a3))
* **confidence:** describe the [#1369](https://github.com/misospace/pr-reviewer-action/issues/1369) merge-safety verifier contract in the README ([#1386](https://github.com/misospace/pr-reviewer-action/issues/1386)) ([#1389](https://github.com/misospace/pr-reviewer-action/issues/1389)) ([d6e6706](https://github.com/misospace/pr-reviewer-action/commit/d6e6706e6604b1e4933bcb275cc28ee3d94148b7))
* **model:** [#1655](https://github.com/misospace/pr-reviewer-action/issues/1655) review — state the checkpoint strip in the terminal-first rationale ([fb24e4d](https://github.com/misospace/pr-reviewer-action/commit/fb24e4d10e2329c507fa09891e33f10b086c1966))
* **model:** [#1655](https://github.com/misospace/pr-reviewer-action/issues/1655) review — state the minimum cacheable prefix floor in the checkpoint rationale ([cf5da65](https://github.com/misospace/pr-reviewer-action/commit/cf5da65b626520dc68dd86e5d2c889ce7cec288c))
* remove external project reference ([8b91cf0](https://github.com/misospace/pr-reviewer-action/commit/8b91cf01bbadcf8c1f280c98227418089cd000fc))
* **v3-migration:** cite live tests-v3 pins for the tool-budget sections ([#1509](https://github.com/misospace/pr-reviewer-action/issues/1509)) ([7f4660e](https://github.com/misospace/pr-reviewer-action/commit/7f4660efe342528841c2db2e87492917ff47eeeb))


### Refactors

* consolidate duplicated untrusted-text fence helpers into context/fence ([#1603](https://github.com/misospace/pr-reviewer-action/issues/1603)) ([5e4ba00](https://github.com/misospace/pr-reviewer-action/commit/5e4ba00448a96442af97b58d7d477b8864a56468))
* dedupe the isPlainObject guard onto one canonical definition per semantic ([#1462](https://github.com/misospace/pr-reviewer-action/issues/1462)) ([e38a4d4](https://github.com/misospace/pr-reviewer-action/commit/e38a4d460c7885f41cc61c1fe62e50c168267554))
* deduplicate fail-closed twin helpers (behavior-preserving simplify pass) ([f9b7885](https://github.com/misospace/pr-reviewer-action/commit/f9b7885df27216dba1bcae75b68dfff72867db9c))
* deduplicate fail-closed twin helpers (rereview git probe, publish guardrails, run-dir gate states) ([09aebe2](https://github.com/misospace/pr-reviewer-action/commit/09aebe23612fc4e55cabd8bde027d067e9241b50))
* **ingress:** delegate Gitea label deliveries to the shared Forgejo projection ([#1693](https://github.com/misospace/pr-reviewer-action/issues/1693)) ([0475130](https://github.com/misospace/pr-reviewer-action/commit/0475130ca377a6a195fd8f44025fac940c8bb12c))
* one canonical implementation for duplicated string-bound helpers ([#1364](https://github.com/misospace/pr-reviewer-action/issues/1364)) ([29a3de0](https://github.com/misospace/pr-reviewer-action/commit/29a3de0e0f7a9ce91c670b0983bf7595b2a64cfb))
* **trace:** make requirement trace non-certifying by default ([#1658](https://github.com/misospace/pr-reviewer-action/issues/1658)) ([#1666](https://github.com/misospace/pr-reviewer-action/issues/1666)) ([590fbce](https://github.com/misospace/pr-reviewer-action/commit/590fbcec9fee0e26020d6744b67c62417b784552))

## [3.8.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.7.0...source-v3.8.0) (2026-10-26)


### Features

* **#1199:** log per-round model latency and provider token usage in native_loop ([#1205](https://github.com/misospace/pr-reviewer-action/issues/1205)) ([4027e09](https://github.com/misospace/pr-reviewer-action/commit/4027e09064ea00fd781f4c2c5a9bc49556a672c9))
* **#1200:** expose per-attempt retry timing and usage in specialist telemetry ([#1204](https://github.com/misospace/pr-reviewer-action/issues/1204)) ([c686241](https://github.com/misospace/pr-reviewer-action/commit/c686241dd86c373e8b97af64d82786f9d2487726))
* **#589:** gate native-review cleanup and inline builds on the platform review surface ([#1184](https://github.com/misospace/pr-reviewer-action/issues/1184)) ([b9fdd3a](https://github.com/misospace/pr-reviewer-action/commit/b9fdd3a13cbb0d35f86485a3ff8a8526909212cf))


### Bug Fixes

* **#1080:** fast-fail exhausted quotas and retired models to configured fallback ([#1126](https://github.com/misospace/pr-reviewer-action/issues/1126)) ([ecbfbb8](https://github.com/misospace/pr-reviewer-action/commit/ecbfbb81b6aac82c81590d4b445d5dc6bf14458c))
* **#1116:** share one trusted-owner proof across the publish run ([#1147](https://github.com/misospace/pr-reviewer-action/issues/1147)) ([0fdc281](https://github.com/misospace/pr-reviewer-action/commit/0fdc281298415963a353d1c457ac9aa1679a1aa2))
* **#1121:** fail the sticky upsert's patch-target selection closed on a truncated issue-comment enumeration ([#1185](https://github.com/misospace/pr-reviewer-action/issues/1185)) ([31d0d8b](https://github.com/misospace/pr-reviewer-action/commit/31d0d8b1702c7e2277e0cdf77f7e85b86369b65c))
* **#1127:** bound the feedback outcome count at MAX_FEEDBACK_COUNT, rejecting over-ceiling events fail-closed ([#1192](https://github.com/misospace/pr-reviewer-action/issues/1192)) ([f582f8a](https://github.com/misospace/pr-reviewer-action/commit/f582f8a580c6e782871a3811aea87884b9f00b57))
* **#1128:** withhold the outcomes artifact when the envelope head is unproven ([#1156](https://github.com/misospace/pr-reviewer-action/issues/1156)) ([106c81f](https://github.com/misospace/pr-reviewer-action/commit/106c81f7f4f9cf2438ebf7489185c2c3a07ed483))
* **#1137:** reserve Unicode-space-terminated suggestion info strings (fail closed on the unverified tail) ([#1179](https://github.com/misospace/pr-reviewer-action/issues/1179)) ([82c3348](https://github.com/misospace/pr-reviewer-action/commit/82c33484e8cc8b5f9dbd32bae73dd532d099f1c8))
* **#1144:** keep only the latest managed bot review visible on every published replacement ([#1172](https://github.com/misospace/pr-reviewer-action/issues/1172)) ([7f128a8](https://github.com/misospace/pr-reviewer-action/commit/7f128a8fb24c1115b43e0dfef48b1448250fe6f8))
* **#1151:** reject control characters in an outcome event's `at` timestamp ([#1186](https://github.com/misospace/pr-reviewer-action/issues/1186)) ([4c162fd](https://github.com/misospace/pr-reviewer-action/commit/4c162fd40b0a9e59cb2ac80a92b7c23b6fbff747))
* **#1152:** fingerprint lane credentials as one-way digests so rotation invalidates a cached review ([#1173](https://github.com/misospace/pr-reviewer-action/issues/1173)) ([c25a846](https://github.com/misospace/pr-reviewer-action/commit/c25a846ffb5785aba2e24e02e982ed75cc66e275))
* **#1155:** fail confidence scorer to unscored on unresolved proof-context pins ([#1187](https://github.com/misospace/pr-reviewer-action/issues/1187)) ([bdaa027](https://github.com/misospace/pr-reviewer-action/commit/bdaa027ee57c18507b1828b0ba3688b88b08db18))
* **#1158:** publish-mode comment publishes the sticky comment with no legacy flag ([#1224](https://github.com/misospace/pr-reviewer-action/issues/1224)) ([87423f4](https://github.com/misospace/pr-reviewer-action/commit/87423f402b50fb0c8ebea5b8caecf35bf5184f84))
* **#1163:** reject NUL-bearing finding paths in every safePath copy via one shared predicate ([#1211](https://github.com/misospace/pr-reviewer-action/issues/1211)) ([2cf9621](https://github.com/misospace/pr-reviewer-action/commit/2cf9621775dc0dbe86b0ff2a7ab4ca3eb872bb58))
* **#1166:** strip model-authored deterministic-cap look-alike from confidence reason ([#1231](https://github.com/misospace/pr-reviewer-action/issues/1231)) ([dc4e1b6](https://github.com/misospace/pr-reviewer-action/commit/dc4e1b60fcd772c0a72cece7e81c5e3c0f022900))
* **#1170:** widen the secret key-name vocabulary and derive the flat masker from it ([#1188](https://github.com/misospace/pr-reviewer-action/issues/1188)) ([4d9e8bb](https://github.com/misospace/pr-reviewer-action/commit/4d9e8bb93849695dfd33765d5f351a11ba9ed878))
* **#1178:** reserve the multi-line suggestion opener spellings (fail closed on the range grammar) ([#1180](https://github.com/misospace/pr-reviewer-action/issues/1180)) ([135737b](https://github.com/misospace/pr-reviewer-action/commit/135737b02a46b1a6d69b62322823910c0de3366f))
* **#1183:** claim gate fork launches before awaiting them ([#1232](https://github.com/misospace/pr-reviewer-action/issues/1232)) ([7b8c0e7](https://github.com/misospace/pr-reviewer-action/commit/7b8c0e7e32ee3c7e54fc8b8df6264068a35daed1))
* **#1193:** honor the documented empty baseSha sentinel in createReviewWorkspace ([#1206](https://github.com/misospace/pr-reviewer-action/issues/1206)) ([9bc172c](https://github.com/misospace/pr-reviewer-action/commit/9bc172c5d20cc4a5d3d87f5a1fabf1229d6f252a))
* **#1194:** isolate stale-workspace sweeping by mirror ownership ([#1219](https://github.com/misospace/pr-reviewer-action/issues/1219)) ([799d93c](https://github.com/misospace/pr-reviewer-action/commit/799d93c6970e6228fb52e664f915617fe6b287db))
* **#1198:** enforce tool-loop-wall-clock-sec as a whole-exchange deadline on both native-loop tiers ([#1201](https://github.com/misospace/pr-reviewer-action/issues/1201)) ([1c6975f](https://github.com/misospace/pr-reviewer-action/commit/1c6975f383ec2ca8c75f2ffd93fbda219597ac0e))
* **#1207:** clamp negative provider-reported token counts in the loop usage aggregate ([#1234](https://github.com/misospace/pr-reviewer-action/issues/1234)) ([2f2165b](https://github.com/misospace/pr-reviewer-action/commit/2f2165bbb746d332785a0c42d9e350f2a4f78bfc))
* **#1210:** route native-loop gh_api and repo_contents through the configured forge capability ([#1215](https://github.com/misospace/pr-reviewer-action/issues/1215)) ([c89e88e](https://github.com/misospace/pr-reviewer-action/commit/c89e88e01e60098105f98f46f21f3b25e88b38ac))
* **#1216:** remove dead deadline-null branches left by the [#1198](https://github.com/misospace/pr-reviewer-action/issues/1198) tier-neutral deadline (CodeQL) ([#1239](https://github.com/misospace/pr-reviewer-action/issues/1239)) ([6fe7ea5](https://github.com/misospace/pr-reviewer-action/commit/6fe7ea5dd250f1c46725a5681d1ee15a684bb643))
* **#1217:** refuse MCP redirects outside the configured server endpoint ([#1218](https://github.com/misospace/pr-reviewer-action/issues/1218)) ([c1c3b58](https://github.com/misospace/pr-reviewer-action/commit/c1c3b58f1ede3b8f7f1df77531a7d9dfd913d7d7))
* **#1220:** advance Anthropic prompt cache through native-loop history ([#1221](https://github.com/misospace/pr-reviewer-action/issues/1221)) ([0c1f6a7](https://github.com/misospace/pr-reviewer-action/commit/0c1f6a7aeb27dd217f793282ff28098ea7cd7293))
* **#1222:** preserve native-loop conversation prefixes across rounds ([#1223](https://github.com/misospace/pr-reviewer-action/issues/1223)) ([bc27284](https://github.com/misospace/pr-reviewer-action/commit/bc2728460af0623f0521a5e2ddb65e7d0c69f211))
* **#1225:** split the query string before Forgejo segment matching ([#1228](https://github.com/misospace/pr-reviewer-action/issues/1228)) ([665854e](https://github.com/misospace/pr-reviewer-action/commit/665854e7e9c8942f12687c43345a7b170451acbd))
* **#1230:** strip cap-note look-alikes the publish-side confidence cut reveals ([#1267](https://github.com/misospace/pr-reviewer-action/issues/1267)) ([e0d5119](https://github.com/misospace/pr-reviewer-action/commit/e0d5119ce98e02689801f6ed84debea93471e0a7))
* **#1233:** stream-cap MCP response bodies before buffering or parsing ([#1241](https://github.com/misospace/pr-reviewer-action/issues/1241)) ([57d3aff](https://github.com/misospace/pr-reviewer-action/commit/57d3aff58f80bfa6b7c3410c2f047390dcc371be))
* **#1235:** clamp negative provider-reported usage in the specialist/gate accounting ([#1237](https://github.com/misospace/pr-reviewer-action/issues/1237)) ([c33bd08](https://github.com/misospace/pr-reviewer-action/commit/c33bd08f06c5686ddb2dcad04325db5d2d1f155a))
* **#1238:** refute source-contradicted input claims before they drive request_changes ([#1240](https://github.com/misospace/pr-reviewer-action/issues/1240)) ([b882a28](https://github.com/misospace/pr-reviewer-action/commit/b882a28c86367204ae7b4b9569b90e5ffef74059))
* **#1242:** rebase claim-unit path and semicolon handling onto current main ([#1243](https://github.com/misospace/pr-reviewer-action/issues/1243)) ([a73a135](https://github.com/misospace/pr-reviewer-action/commit/a73a135777297cad0ea502d8307dde932571a3f5))
* **#1246:** preserve explicit ai-temperature zero ([f5c7151](https://github.com/misospace/pr-reviewer-action/commit/f5c715119b95190fee4abb27e1dc25fb06195983))
* **#1247:** accept explicit platform=tangled in typed config ([#1271](https://github.com/misospace/pr-reviewer-action/issues/1271)) ([9cfc3d4](https://github.com/misospace/pr-reviewer-action/commit/9cfc3d41ef4c21a6a22a57e0d1aca86ac7c60ecb))
* **#1248:** preserve enforcement verdict-source after relax-then-force ([#1266](https://github.com/misospace/pr-reviewer-action/issues/1266)) ([a31fe13](https://github.com/misospace/pr-reviewer-action/commit/a31fe13e90dc2d1243323127b60e3501ccf45731))
* **#1249:** keep findings in the body-only native review fallback ([#1281](https://github.com/misospace/pr-reviewer-action/issues/1281)) ([4128abd](https://github.com/misospace/pr-reviewer-action/commit/4128abd28dcdb5686db74cacc50d1e9cfba986a2))
* **#1258:** adaptively fence untrusted diff/manifest/evidence bytes ([#1261](https://github.com/misospace/pr-reviewer-action/issues/1261)) ([3b2a224](https://github.com/misospace/pr-reviewer-action/commit/3b2a22493d25407e179bb7dff171f7fd77d25c6a))
* **#1259:** secure web_fetch DNS and transport ([126b251](https://github.com/misospace/pr-reviewer-action/commit/126b25103ae03ba4743e0e3950c87cbef1f145bb))
* **#1262:** rebase independent claim-kind decisions onto current main ([#1276](https://github.com/misospace/pr-reviewer-action/issues/1276)) ([ff43184](https://github.com/misospace/pr-reviewer-action/commit/ff431847d2d5351df6d4d46248d9363e189d6b8a))
* **#1263:** narrow the revision-qualifier scan so incidental version-like tokens cannot block a refutation ([#1270](https://github.com/misospace/pr-reviewer-action/issues/1270)) ([9c8ff4a](https://github.com/misospace/pr-reviewer-action/commit/9c8ff4a32649bff9d320988ffd6b3eb5b10b6d75))
* **#1268:** prevent forged confidence cap notes ([0fb75e9](https://github.com/misospace/pr-reviewer-action/commit/0fb75e90f623159c655a47014689daf4a5971df5))
* **#1272:** start the bootstrap-runtime stubs under a shell-less PATH ([#1275](https://github.com/misospace/pr-reviewer-action/issues/1275)) ([fac1343](https://github.com/misospace/pr-reviewer-action/commit/fac13431630df00afc3103e4f4591c4ea352cf6f))
* **#1274:** resolve the bootstrap's own directory without external dirname ([#1277](https://github.com/misospace/pr-reviewer-action/issues/1277)) ([cde6ef9](https://github.com/misospace/pr-reviewer-action/commit/cde6ef9b855ce06751f74e718213b216f42db3b6))
* **deps:** update dependency astro (7.4.1 → 7.4.2) ([#1190](https://github.com/misospace/pr-reviewer-action/issues/1190)) ([29386e3](https://github.com/misospace/pr-reviewer-action/commit/29386e36fc0e4b88b0e81d54dfb56f38eb12fdfe))
* **deps:** update node.js (24.22.0 → v24.22.1) ([#1189](https://github.com/misospace/pr-reviewer-action/issues/1189)) ([0808afd](https://github.com/misospace/pr-reviewer-action/commit/0808afd775ed84b6229c3f71804582d7c5bb0b39))
* **review:** enable specialist Anthropic effort support ([#1197](https://github.com/misospace/pr-reviewer-action/issues/1197)) ([e647d9b](https://github.com/misospace/pr-reviewer-action/commit/e647d9bfbe06a5ccd877bf6ab91e01cf3bbcba5c))
* **test:** allow dogfood specialist effort assertion ([#1212](https://github.com/misospace/pr-reviewer-action/issues/1212)) ([2a7c1d3](https://github.com/misospace/pr-reviewer-action/commit/2a7c1d30a43c74fbee313a024284d551a68962ba))
* **tool-loop:** keep an omitted temperature omitted on native_loop turns ([#1209](https://github.com/misospace/pr-reviewer-action/issues/1209)) ([46b6b7b](https://github.com/misospace/pr-reviewer-action/commit/46b6b7b4b8f161316bfa1ba6f55dc6c2223f62e6))


### Chores

* **#1203:** scope real-PR corpus candidate_count to pre-audit candidates ([#1236](https://github.com/misospace/pr-reviewer-action/issues/1236)) ([2139ce4](https://github.com/misospace/pr-reviewer-action/commit/2139ce408bb2989a888cc39769180bbd97ff1cf5))


### Documentation

* **#1124:** document harness-unreadable and coverage:unknown in the telemetry field table ([#1208](https://github.com/misospace/pr-reviewer-action/issues/1208)) ([deac6f1](https://github.com/misospace/pr-reviewer-action/commit/deac6f1097e48b2c88f1270de5e6afb3514bed2b))
* **eval:** document semantic-fixture directory placement ([#1167](https://github.com/misospace/pr-reviewer-action/issues/1167)) ([#1227](https://github.com/misospace/pr-reviewer-action/issues/1227)) ([76ac941](https://github.com/misospace/pr-reviewer-action/commit/76ac941c88ff69c7020fd39a8acdc40e72a26ca7))


### Refactors

* **v3:** one Python str.strip implementation on platform/py ([#1245](https://github.com/misospace/pr-reviewer-action/issues/1245)) ([e452897](https://github.com/misospace/pr-reviewer-action/commit/e4528975262f053ffec8f81bb794e75333fe4237))

## [3.7.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.6.0...source-v3.7.0) (2026-10-20)


### Features

* **#1073:** independent post-review confidence scorer (advisory, opt-in) ([#1140](https://github.com/misospace/pr-reviewer-action/issues/1140)) ([a6a51a2](https://github.com/misospace/pr-reviewer-action/commit/a6a51a293037b5426d041490724c3d29e168380d))
* **#588:** publish and update the managed top-level Tangled review record ([#1118](https://github.com/misospace/pr-reviewer-action/issues/1118)) ([3699401](https://github.com/misospace/pr-reviewer-action/commit/3699401721f88f20c883003a0ff31ed0c1b1fd38))
* **acquisition:** repository mirror cache and isolated per-review workspaces ([#732](https://github.com/misospace/pr-reviewer-action/issues/732)) ([#1125](https://github.com/misospace/pr-reviewer-action/issues/1125)) ([f14a977](https://github.com/misospace/pr-reviewer-action/commit/f14a9773780b7387c3fe1594994aab364c92a6b9))
* **ingress:** GitHub App auth + capability seam — every forge read/write through the capability, not a CLI ([#729](https://github.com/misospace/pr-reviewer-action/issues/729)) ([#1120](https://github.com/misospace/pr-reviewer-action/issues/1120)) ([a44ea97](https://github.com/misospace/pr-reviewer-action/commit/a44ea977256d779d6bfa6bcdb00d55ee33ba5ce8))
* **outcomes:** finding-outcome and feedback data contract ([#1027](https://github.com/misospace/pr-reviewer-action/issues/1027)) ([#1115](https://github.com/misospace/pr-reviewer-action/issues/1115)) ([bdeab8a](https://github.com/misospace/pr-reviewer-action/commit/bdeab8aa7b715f60f68d0af41db6a06ab411c0e8))
* **review:** enable trusted repository skills ([#1134](https://github.com/misospace/pr-reviewer-action/issues/1134)) ([0d26862](https://github.com/misospace/pr-reviewer-action/commit/0d2686224707192b4ac7def8213c1d9cbc12c143))


### Bug Fixes

* **#1112:** reserve container-prefixed suggestion openers behind blockquote/list prefixes ([#1135](https://github.com/misospace/pr-reviewer-action/issues/1135)) ([2d0d39f](https://github.com/misospace/pr-reviewer-action/commit/2d0d39f73b0c6a9691545add3a2192d1d2c3ad9d))
* **#1119:** make merge and prescription keys injective against NUL forgery ([#1150](https://github.com/misospace/pr-reviewer-action/issues/1150)) ([6fade46](https://github.com/misospace/pr-reviewer-action/commit/6fade46a579fe1ea238e882300d84663cb1ece41))
* **#1130:** validate persisted job identities and reject duplicate queue ids ([#1171](https://github.com/misospace/pr-reviewer-action/issues/1171)) ([c8b77a9](https://github.com/misospace/pr-reviewer-action/commit/c8b77a967283d0b4e6e6e05485c53439079bb20f))
* **#1131:** bound platform text/JSON response bodies while streaming ([#1169](https://github.com/misospace/pr-reviewer-action/issues/1169)) ([1855642](https://github.com/misospace/pr-reviewer-action/commit/18556429227e3ad144b61c4122ce580b8d599b64))
* **#1136:** dissolve an unclosed ordinary fence that would swallow the validated prescription ([#1139](https://github.com/misospace/pr-reviewer-action/issues/1139)) ([bac85a1](https://github.com/misospace/pr-reviewer-action/commit/bac85a1e825c5da6d5aaf93b73f6fef4065c0022))
* **#1141:** retire supersession-aborted generations on failed executor settle ([#1168](https://github.com/misospace/pr-reviewer-action/issues/1168)) ([31342a1](https://github.com/misospace/pr-reviewer-action/commit/31342a16e0e6e5dc2a1b6401e27a147395b4e885)), closes [#1141](https://github.com/misospace/pr-reviewer-action/issues/1141)
* **#1145:** review_verdict publishes the verdict; bounded tool-loop evidence-repair continuation; confirmed-unmet escalation ([#1164](https://github.com/misospace/pr-reviewer-action/issues/1164)) ([716adb1](https://github.com/misospace/pr-reviewer-action/commit/716adb1a2f4455c6b02cf6f2611d2e38d9e41247))
* **#1149:** route persisted raw provider bodies through redactTextDeep ([#1153](https://github.com/misospace/pr-reviewer-action/issues/1153)) ([04e5bd1](https://github.com/misospace/pr-reviewer-action/commit/04e5bd11c695344a0c6e3553ea15ddc04e69387f))
* **#1154:** credential-shape redact the PR-authored artifact family (incl. diff path headers) ([#1157](https://github.com/misospace/pr-reviewer-action/issues/1157)) ([f5f8f74](https://github.com/misospace/pr-reviewer-action/commit/f5f8f74e0e3359230bb14193a29aed2156051f11))
* **#1159:** redact fetched linked-issue bodies at the projection seam ([#1174](https://github.com/misospace/pr-reviewer-action/issues/1174)) ([a66b9e9](https://github.com/misospace/pr-reviewer-action/commit/a66b9e96fe005a6ad793d2da93bc9a85ba8be870))
* **#1161:** publish the review_verdict verdict; add review_blockers mode ([#1162](https://github.com/misospace/pr-reviewer-action/issues/1162)) ([1ceebd8](https://github.com/misospace/pr-reviewer-action/commit/1ceebd8e9684d1e0a4159d53b16b1459dfbd86b1)), closes [#1161](https://github.com/misospace/pr-reviewer-action/issues/1161)
* **deps:** update dependency astro (7.4.0 → 7.4.1) ([#1160](https://github.com/misospace/pr-reviewer-action/issues/1160)) ([cf8d3f1](https://github.com/misospace/pr-reviewer-action/commit/cf8d3f1c2cdd16ea992b5d0c860a7388d37bfe29))


### Chores

* **deps:** lock file maintenance ([#1148](https://github.com/misospace/pr-reviewer-action/issues/1148)) ([c3f04c5](https://github.com/misospace/pr-reviewer-action/commit/c3f04c5bca14dc899de0b74094b5fa7e00fa915e))
* **dev:** add reproducible Node development bootstrap ([#1142](https://github.com/misospace/pr-reviewer-action/issues/1142)) ([57947fc](https://github.com/misospace/pr-reviewer-action/commit/57947fcf50bceda5235c2fad7a9fe41b4eb5778f))

## [3.6.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.5.0...source-v3.6.0) (2026-10-18)


### Features

* **#1037:** send ai-extra-headers on every AI provider request ([#1092](https://github.com/misospace/pr-reviewer-action/issues/1092)) ([a640068](https://github.com/misospace/pr-reviewer-action/commit/a640068e855d45f264737da3b05e30a6566f7816))
* **#847:** record tool_stop_reason in the metadata marker on every harness run ([#1122](https://github.com/misospace/pr-reviewer-action/issues/1122)) ([c9a0c0e](https://github.com/misospace/pr-reviewer-action/commit/c9a0c0e242027fe52e91972011560213108bfa8a))
* **deps:** update dependency astro (5.18.2 → 7.4.0) ([#1091](https://github.com/misospace/pr-reviewer-action/issues/1091)) ([4e22d0d](https://github.com/misospace/pr-reviewer-action/commit/4e22d0d0df17f8bf609fd6301b0dee26aa39983d))
* **findings:** actionable suggestions and durable usefulness feedback ([#1101](https://github.com/misospace/pr-reviewer-action/issues/1101)) ([6db0b06](https://github.com/misospace/pr-reviewer-action/commit/6db0b063586f885e105111920103f7d1a7b8dd03))
* **reviewer:** stamp provenance on related-code corpus snippets ([#1104](https://github.com/misospace/pr-reviewer-action/issues/1104)) ([041c68d](https://github.com/misospace/pr-reviewer-action/commit/041c68d239a87255910962939e4cf0056e9f33da))
* **review:** opt-in trusted-base repository skills ([#1081](https://github.com/misospace/pr-reviewer-action/issues/1081)) ([154ead3](https://github.com/misospace/pr-reviewer-action/commit/154ead31350475fc2ba85d2c6ff5790cb0e3ed68))


### Bug Fixes

* **#1024:** bind Forgejo event hints to signed payload action ([#1103](https://github.com/misospace/pr-reviewer-action/issues/1103)) ([b2fafa0](https://github.com/misospace/pr-reviewer-action/commit/b2fafa00c5c265b5d0aed27d050d1d22d6e71730))
* **#1037:** mask configured extra-header values on provider response surfaces ([#1094](https://github.com/misospace/pr-reviewer-action/issues/1094)) ([20d3dc9](https://github.com/misospace/pr-reviewer-action/commit/20d3dc9a5d28012096294841d17d291274644f7f))
* **#1044:** surface the requirement-trace repair-pass outcome in the artifact and rendered trace ([#1105](https://github.com/misospace/pr-reviewer-action/issues/1105)) ([47fa8cf](https://github.com/misospace/pr-reviewer-action/commit/47fa8cf7c3eb80b7539954f6c5aa8cb6c163db82))
* **#1093:** trusted Forgejo owner identity; no empty inline reviews on clean re-review ([#1097](https://github.com/misospace/pr-reviewer-action/issues/1097)) ([82d4cbc](https://github.com/misospace/pr-reviewer-action/commit/82d4cbc54decdc4b721cf0aaa9e5f4f721429c75))
* **#1098:** GitHub sticky upsert only patches trusted-owner comments ([#1100](https://github.com/misospace/pr-reviewer-action/issues/1100)) ([2e7adfb](https://github.com/misospace/pr-reviewer-action/commit/2e7adfb7fe8a3ce31949df2f710779b02257b36b))
* **#1099:** resolve trusted owner once per publish run ([#1109](https://github.com/misospace/pr-reviewer-action/issues/1109)) ([37fccd2](https://github.com/misospace/pr-reviewer-action/commit/37fccd28d7a107145e65e2ad30b8ad787cccdaf7))
* **#1102:** bind check update event kinds to signed payload shape ([#1106](https://github.com/misospace/pr-reviewer-action/issues/1106)) ([82c862f](https://github.com/misospace/pr-reviewer-action/commit/82c862f4822b9689c6bcdf5e9adeed6fa2c80ab0))
* **#1107:** reserve model suggestion openers and unify feedback precheck ([#1110](https://github.com/misospace/pr-reviewer-action/issues/1110)) ([09a05ed](https://github.com/misospace/pr-reviewer-action/commit/09a05ed8e4d5970bc3ffa9adf925ae59e5474d52))
* **#1114:** minimize superseded advisory reviews on incomplete re-runs ([#1129](https://github.com/misospace/pr-reviewer-action/issues/1129)) ([2376d50](https://github.com/misospace/pr-reviewer-action/commit/2376d5073948fe1bb6c84b7985ff5014206152ed))
* **ci:** follow the fork workflow rename ([05fe106](https://github.com/misospace/pr-reviewer-action/commit/05fe10694099333a178c455e35da2db37f72d619))
* **ci:** follow the fork workflow rename ([99836fd](https://github.com/misospace/pr-reviewer-action/commit/99836fd12e5264e55229ca4e9e03d1f4731d0059))
* **requirement-trace:** stop process/risk notes forcing CHANGES_REQUESTED ([#1095](https://github.com/misospace/pr-reviewer-action/issues/1095)) ([#1096](https://github.com/misospace/pr-reviewer-action/issues/1096)) ([584ca94](https://github.com/misospace/pr-reviewer-action/commit/584ca940ede94718352471a5f268211ea04fafb0))


### Performance Improvements

* **#1078:** memoize fixture integrity and fail fast on bad corpora ([#1111](https://github.com/misospace/pr-reviewer-action/issues/1111)) ([bda231b](https://github.com/misospace/pr-reviewer-action/commit/bda231b908a96818d1f02d24eb18ffaa7e4ddc02))


### Documentation

* add release-notes house style guide ([#1082](https://github.com/misospace/pr-reviewer-action/issues/1082)) ([438f090](https://github.com/misospace/pr-reviewer-action/commit/438f090c5dae2ae8b7e17bc9db376da237a1d371))

## [3.5.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.4.1...source-v3.5.0) (2026-10-15)


### Features

* **eval:** reproducible heterogeneous model/profile lanes for [#967](https://github.com/misospace/pr-reviewer-action/issues/967) ([#1022](https://github.com/misospace/pr-reviewer-action/issues/1022)) ([492c743](https://github.com/misospace/pr-reviewer-action/commit/492c743f89afa2eddf233c08b80a5682b2388297))
* **forge:** route Python tooling through a configured forge capability ([#1041](https://github.com/misospace/pr-reviewer-action/issues/1041)) ([#1039](https://github.com/misospace/pr-reviewer-action/issues/1039)) ([c235b7d](https://github.com/misospace/pr-reviewer-action/commit/c235b7d5f1c2f91e5260b73fa25f2a9ffede59b5))
* **ingress:** self-hosted Forgejo webhook/auth/reconciliation adapter ([#730](https://github.com/misospace/pr-reviewer-action/issues/730)) ([#1019](https://github.com/misospace/pr-reviewer-action/issues/1019)) ([c16c85b](https://github.com/misospace/pr-reviewer-action/commit/c16c85b0e708ac8f71e6e72cd343b540c8f21e35))
* **model:** allow response-format overrides per model lane ([#1009](https://github.com/misospace/pr-reviewer-action/issues/1009)) ([#1040](https://github.com/misospace/pr-reviewer-action/issues/1040)) ([20cab2d](https://github.com/misospace/pr-reviewer-action/commit/20cab2d572ae5967cdc745d7da42cd46f8dfc16c))
* **model:** independent ai-fallback-reasoning-effort override ([#1053](https://github.com/misospace/pr-reviewer-action/issues/1053)) ([cd20d43](https://github.com/misospace/pr-reviewer-action/commit/cd20d435205fc20efed9886a6dfdc7784e45f7f9))
* **model:** independent ai-fallback-reasoning-effort override ([#1053](https://github.com/misospace/pr-reviewer-action/issues/1053)) ([51cad39](https://github.com/misospace/pr-reviewer-action/commit/51cad39880d2b745874499ed32ba5b394e7d7b56))
* **model:** per-profile reasoning effort for OpenAI and Anthropic ([#998](https://github.com/misospace/pr-reviewer-action/issues/998)) ([#1049](https://github.com/misospace/pr-reviewer-action/issues/1049)) ([01dda91](https://github.com/misospace/pr-reviewer-action/commit/01dda91efa706a0cb62a59fb30cbd852215d0ed0))
* **queue:** durable review-queue scheduling semantics ([#731](https://github.com/misospace/pr-reviewer-action/issues/731)) ([#1021](https://github.com/misospace/pr-reviewer-action/issues/1021)) ([e9582f5](https://github.com/misospace/pr-reviewer-action/commit/e9582f532b22ef0db56c20ae03563bf9616a19d4))
* **tangled:** fetch latest pull round and normalize patch-blob diff/files ([#586](https://github.com/misospace/pr-reviewer-action/issues/586)) ([#1012](https://github.com/misospace/pr-reviewer-action/issues/1012)) ([e7db913](https://github.com/misospace/pr-reviewer-action/commit/e7db913365d4e89a792dee30164cf712bcd221a4))
* **tangled:** normalize pull metadata into the platform read seam ([#585](https://github.com/misospace/pr-reviewer-action/issues/585)) ([#1013](https://github.com/misospace/pr-reviewer-action/issues/1013)) ([aa12fff](https://github.com/misospace/pr-reviewer-action/commit/aa12fffaf9d31abd0775fda8fbbaeba91194be29))
* **triage:** add first-class human-review triage output ([#1003](https://github.com/misospace/pr-reviewer-action/issues/1003)) ([#1051](https://github.com/misospace/pr-reviewer-action/issues/1051)) ([9cf25c8](https://github.com/misospace/pr-reviewer-action/commit/9cf25c8412beefc1fbc71a9d13965bfe8af5a5ee))
* **triage:** route required human review to trusted reviewer targets ([#1005](https://github.com/misospace/pr-reviewer-action/issues/1005)) ([bcdda85](https://github.com/misospace/pr-reviewer-action/commit/bcdda85118bef65e3c8a40d5c698d4efab73fa46))
* **triage:** route required human review to trusted reviewer targets ([#1005](https://github.com/misospace/pr-reviewer-action/issues/1005)) ([3d4ec70](https://github.com/misospace/pr-reviewer-action/commit/3d4ec70085a09d5a77f02ee0e43ee98c89dc2622))


### Bug Fixes

* **ci:** repair dogfood regressions and retire obsolete Python test debt ([#1060](https://github.com/misospace/pr-reviewer-action/issues/1060)) ([afd5013](https://github.com/misospace/pr-reviewer-action/commit/afd50132f1bb87b1a174b5a4515fb7c4d978891c))
* **classification:** treat self-location readlink as trusted path bookkeeping ([#1034](https://github.com/misospace/pr-reviewer-action/issues/1034)) ([#1042](https://github.com/misospace/pr-reviewer-action/issues/1042)) ([92424f9](https://github.com/misospace/pr-reviewer-action/commit/92424f95006e478ce5152fba9377d67551696df1))
* **config:** preserve unset fallback effort in hash ([c6630d7](https://github.com/misospace/pr-reviewer-action/commit/c6630d7051fba50815c0764396d8f2cac272b223))
* **deps:** update dependency @types/node (24.19.1 → 24.19.2) ([#1023](https://github.com/misospace/pr-reviewer-action/issues/1023)) ([e44a237](https://github.com/misospace/pr-reviewer-action/commit/e44a23736f38de52e175cef8e75886072ed07028))
* **enforcement:** confirm documentation trace rows only from their named target source ([86229e0](https://github.com/misospace/pr-reviewer-action/commit/86229e0ba078d900908302549552eb0a1e2be334))
* **enforcement:** harden documentation scan per independent review ([259de11](https://github.com/misospace/pr-reviewer-action/commit/259de11f78e39a5d35647d668f09394e4c3169d4))
* **forgejo:** Fix CI timeout on V16 API ([#1046](https://github.com/misospace/pr-reviewer-action/issues/1046)) ([8350071](https://github.com/misospace/pr-reviewer-action/commit/83500713ca546772eb31a7bb1f4e7adfbdc51c1a))
* **forgejo:** Fix Forgejo authorized_integration mode ([#1045](https://github.com/misospace/pr-reviewer-action/issues/1045)) ([6b38cbe](https://github.com/misospace/pr-reviewer-action/commit/6b38cbe0e32de71ea7bc0510816cc53412b80b1b))
* **ingress:** bind reconciliation jobs to the configured repository ([#1025](https://github.com/misospace/pr-reviewer-action/issues/1025)) ([#1052](https://github.com/misospace/pr-reviewer-action/issues/1052)) ([d1cff53](https://github.com/misospace/pr-reviewer-action/commit/d1cff53a6b33ec7b59a428e6ea9ec83b830bc4c2))
* **model:** declare review_triage_targets in strict OpenAI verdict schemas ([aec5111](https://github.com/misospace/pr-reviewer-action/commit/aec51114db9bf60b98f419065a98f7f3d120f0e4))
* **model:** make Anthropic structured-output semantics truthful and recover usable verdicts ([7a7e130](https://github.com/misospace/pr-reviewer-action/commit/7a7e1308f88e068ae21997e567b8e5cdbbae0c41))
* **model:** make Anthropic structured-output semantics truthful and recover usable verdicts ([816927b](https://github.com/misospace/pr-reviewer-action/commit/816927bd27feffb63820333386bbe5ac0491c10f))
* **model:** mask configured secrets before diagnostic truncation; specialist response-format via tierResponseFormat ([f533d65](https://github.com/misospace/pr-reviewer-action/commit/f533d656999e35e8a1ba097f98f703b890cbcb66))
* **model:** report the effective wire format after a 400 strip recovery; CodeQL cleanup ([f183288](https://github.com/misospace/pr-reviewer-action/commit/f183288d98fb6b6ab15ba92f80e2590eebc442dd))
* **partition:** fail-closed no-diff coverage and bind outcomes to plan round ([#1026](https://github.com/misospace/pr-reviewer-action/issues/1026)) ([#1031](https://github.com/misospace/pr-reviewer-action/issues/1031)) ([55ecf00](https://github.com/misospace/pr-reviewer-action/commit/55ecf0050f260ea56180a146844c444afc873354))
* **precheck:** fingerprint the effective triage routing mode ([20ff2e2](https://github.com/misospace/pr-reviewer-action/commit/20ff2e2122b3b75154ba063af5da63249447e089))
* **publish:** fail closed on a malformed requested-reviewers GET ([#1079](https://github.com/misospace/pr-reviewer-action/issues/1079)) ([5738670](https://github.com/misospace/pr-reviewer-action/commit/5738670be1ca48a9ec403eeabf646fbf8c558180))
* **publish:** safely retire superseded managed inline comments ([#1050](https://github.com/misospace/pr-reviewer-action/issues/1050)) ([cc1fa07](https://github.com/misospace/pr-reviewer-action/commit/cc1fa074cc486da697616e49f2c485058feebb75))
* **requirement-trace:** stop non-code acceptance criteria falsely blocking approval ([#1062](https://github.com/misospace/pr-reviewer-action/issues/1062)) ([50bf601](https://github.com/misospace/pr-reviewer-action/commit/50bf6015ffb47db859a8e17635fbe1dc80be0a74))
* **requirement-trace:** stop non-code acceptance criteria falsely blocking approval ([#1062](https://github.com/misospace/pr-reviewer-action/issues/1062)) ([8f93a01](https://github.com/misospace/pr-reviewer-action/commit/8f93a010c5376cb33ab8aecff943407e9bc4df95))
* **reviewer:** carry source-evidence provenance through model-visible tool output ([#1015](https://github.com/misospace/pr-reviewer-action/issues/1015)) ([#1029](https://github.com/misospace/pr-reviewer-action/issues/1029)) ([afe282f](https://github.com/misospace/pr-reviewer-action/commit/afe282f5fa3e5b343946f9d927c165db20286cf5))
* **specialists:** apply overrun recovery to the combined-scout path ([6fcb154](https://github.com/misospace/pr-reviewer-action/commit/6fcb154bddcfba352349e7e20f2176b0e0598c56))
* **specialists:** classify malformed/no-lead responses as parser ([2bfa3ca](https://github.com/misospace/pr-reviewer-action/commit/2bfa3ca3ef6042571737595f72e0a20d739b98d9))
* **specialists:** detect Anthropic overruns, raise cap ([4abbfb1](https://github.com/misospace/pr-reviewer-action/commit/4abbfb18e0ed510712bbd93f0bb58957a390fded))
* **specialists:** detect streamed Anthropic overruns and raise the default cap to 16K ([d60da4a](https://github.com/misospace/pr-reviewer-action/commit/d60da4abe3e0e024a084b7bd2f898c21b1738565))
* **specialists:** only report overrun recovery when the retry is adopted ([d54ab2b](https://github.com/misospace/pr-reviewer-action/commit/d54ab2bcd12590064a80d823d316a3b7c0a57b62))
* **specialists:** retry completion-limit responses with zero leads ([5d23b68](https://github.com/misospace/pr-reviewer-action/commit/5d23b689cd6abe8ffe6cbafe30a97f614de778a9))
* **tools:** make smart-tier loop round and wall-clock limits settable ([#1020](https://github.com/misospace/pr-reviewer-action/issues/1020)) ([#1032](https://github.com/misospace/pr-reviewer-action/issues/1032)) ([f5b3e11](https://github.com/misospace/pr-reviewer-action/commit/f5b3e115d1c3f805eda479040025552c00b1f623))


### Performance Improvements

* **ci:** stop tests paying the real transport backoff ([8b8f0d1](https://github.com/misospace/pr-reviewer-action/commit/8b8f0d16b5348c07f5f62a210e8b9f093f683ce3))
* **ci:** stop tests paying the real transport backoff ([4fd2a05](https://github.com/misospace/pr-reviewer-action/commit/4fd2a052055736312c341ad40a819f5593f64768))


### Chores

* **test:** drop unreferenced dogfood-623 and test-evidence artifacts ([496e2d0](https://github.com/misospace/pr-reviewer-action/commit/496e2d052ab9d8e0640e89ce7b75c402fc2a9a77))
* **test:** drop unreferenced dogfood-623 and test-evidence artifacts ([e1d1ff8](https://github.com/misospace/pr-reviewer-action/commit/e1d1ff826457d45f4def6fea5563f00503022048)), closes [#1063](https://github.com/misospace/pr-reviewer-action/issues/1063)


### Documentation

* **agents:** align normative guidance with shipped v3 action ([#1055](https://github.com/misospace/pr-reviewer-action/issues/1055)) ([34d68f1](https://github.com/misospace/pr-reviewer-action/commit/34d68f17e57751e7279fc2391a3277e67c461ef0))
* **ci:** record the observed after-CI numbers ([67d2f16](https://github.com/misospace/pr-reviewer-action/commit/67d2f16bd4bb61224ade6d81787ebf194a7c2fda))
* **requirement-trace:** pin non-code proof shapes in contract doc ([bf6a2b2](https://github.com/misospace/pr-reviewer-action/commit/bf6a2b2de45451e3792c1bd77ba297b9e8fb50b2))


### Refactors

* **config:** drop no-op Action-input carve-outs ([68b7f61](https://github.com/misospace/pr-reviewer-action/commit/68b7f61a46a02d45ee3fba56e950ec05d07b044a))
* **config:** drop no-op Action-input carve-outs ([027e94c](https://github.com/misospace/pr-reviewer-action/commit/027e94c4171889ec5e41bbb09876d2bc46847a6d))
* **run:** extract the step-summary seam from runReview ([afdef1c](https://github.com/misospace/pr-reviewer-action/commit/afdef1cb63f8f99e831b16f78abd3e2cc6fc9805))
* **run:** extract the step-summary seam from runReview ([7a82877](https://github.com/misospace/pr-reviewer-action/commit/7a828779f1f35b8b85f56cf967544a23c6b80c39))

## [3.4.1](https://github.com/misospace/pr-reviewer-action/compare/source-v3.4.0...source-v3.4.1) (2026-10-07)


### Bug Fixes

* **model:** keep 5xx on the tier retry budget ([#1006](https://github.com/misospace/pr-reviewer-action/issues/1006)) ([#1007](https://github.com/misospace/pr-reviewer-action/issues/1007)) ([106f284](https://github.com/misospace/pr-reviewer-action/commit/106f284271f4f77dfbb0b3d3da659dcab61348e2))

## [3.4.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.3.0...source-v3.4.0) (2026-10-07)


### Features

* **precheck:** skip draft PRs deterministically ([#972](https://github.com/misospace/pr-reviewer-action/issues/972)) ([3634ed5](https://github.com/misospace/pr-reviewer-action/commit/3634ed5ef2ec87bc377a83c9798509db166b535a))
* **requirement-trace:** support distributed enforcement ([#981](https://github.com/misospace/pr-reviewer-action/issues/981)) ([306d92c](https://github.com/misospace/pr-reviewer-action/commit/306d92c3692b2f45b7d0b6b469eda51ce60cd8cd)), closes [#962](https://github.com/misospace/pr-reviewer-action/issues/962)
* **specialists:** trusted model-profile overrides ([#966](https://github.com/misospace/pr-reviewer-action/issues/966)) ([#979](https://github.com/misospace/pr-reviewer-action/issues/979)) ([d791545](https://github.com/misospace/pr-reviewer-action/commit/d791545b57c93eb5b11265e52aa5f641cdbbe26c))


### Bug Fixes

* **ci-evidence:** carry raw check conclusions ([#995](https://github.com/misospace/pr-reviewer-action/issues/995)) ([97a24ba](https://github.com/misospace/pr-reviewer-action/commit/97a24bafa9234553fffde3b49665000375ce6e79))
* **classification:** ignore `../` inside comments ([#960](https://github.com/misospace/pr-reviewer-action/issues/960)) ([#968](https://github.com/misospace/pr-reviewer-action/issues/968)) ([811dfcc](https://github.com/misospace/pr-reviewer-action/commit/811dfccc1007f28b0db389a4d5a2e684a36be06e))
* **corpus:** stop labelling every PR diff as truncated ([#992](https://github.com/misospace/pr-reviewer-action/issues/992)) ([605b7ee](https://github.com/misospace/pr-reviewer-action/commit/605b7eef7ea0dbe94b538122097e3abbb4eb9590))
* **forgejo:** auto-discover own CI status ([#984](https://github.com/misospace/pr-reviewer-action/issues/984)) ([e579697](https://github.com/misospace/pr-reviewer-action/commit/e5796977b9aeb3dcff0c4a79b06fd31f123bba75))
* **gate:** put the blocking findings on the failed check and in the step summary ([#975](https://github.com/misospace/pr-reviewer-action/issues/975)) ([#988](https://github.com/misospace/pr-reviewer-action/issues/988)) ([e5106a1](https://github.com/misospace/pr-reviewer-action/commit/e5106a1820f6fc539045fad2a06068066ce68d76))
* **model:** stop retrying non-retryable HTTP errors, unblock degraded verdicts ([#987](https://github.com/misospace/pr-reviewer-action/issues/987)) ([0911d88](https://github.com/misospace/pr-reviewer-action/commit/0911d88f1a2d7959b859700f220f1f11785aecd2)), closes [#978](https://github.com/misospace/pr-reviewer-action/issues/978)
* **precheck:** authenticate managed-body provenance before skips ([#973](https://github.com/misospace/pr-reviewer-action/issues/973)) ([0f5ef1f](https://github.com/misospace/pr-reviewer-action/commit/0f5ef1fb1239b5e5e3a7138e0fbdf5f16de97f7c))
* **precheck:** paginate GitHub managed reads ([#971](https://github.com/misospace/pr-reviewer-action/issues/971)) ([aac8a77](https://github.com/misospace/pr-reviewer-action/commit/aac8a77e0034a446eeb959ecd1c88acb7cb28f39))
* **precheck:** paginate GitHub managed reads ([#971](https://github.com/misospace/pr-reviewer-action/issues/971)) ([fa8903c](https://github.com/misospace/pr-reviewer-action/commit/fa8903c0b96320fd8d6beec3c07c5c544874290f))
* **redact:** mask dashed sk- key families in source evidence ([#997](https://github.com/misospace/pr-reviewer-action/issues/997)) ([54436f3](https://github.com/misospace/pr-reviewer-action/commit/54436f360bec016dd77ff9f216f75e1a3b7b8417))
* **redact:** mask OpenAI-style sk- keys in published prose ([#991](https://github.com/misospace/pr-reviewer-action/issues/991)) ([ad8fa7f](https://github.com/misospace/pr-reviewer-action/commit/ad8fa7f53c83614ba31c997f16dcc6576ed14437)), closes [#989](https://github.com/misospace/pr-reviewer-action/issues/989)
* **redact:** mask remaining verified sk- families ([#1002](https://github.com/misospace/pr-reviewer-action/issues/1002)) ([fcdf907](https://github.com/misospace/pr-reviewer-action/commit/fcdf9077bd8a2f7946fed2039121ec67d02c6d9e))
* **requirement-trace:** accept deterministic state proofs ([#985](https://github.com/misospace/pr-reviewer-action/issues/985)) ([#990](https://github.com/misospace/pr-reviewer-action/issues/990)) ([ce437eb](https://github.com/misospace/pr-reviewer-action/commit/ce437ebecf43f08c676df8184cc614e9607abfc6))
* **requirement-trace:** repair a verdict with no trace claims ([#959](https://github.com/misospace/pr-reviewer-action/issues/959)) ([#963](https://github.com/misospace/pr-reviewer-action/issues/963)) ([079f485](https://github.com/misospace/pr-reviewer-action/commit/079f4856efd223d457fa7ed13a08f06a5ecd7786))
* **requirements:** treat hyphenated code spans as atomic subject terms ([#1001](https://github.com/misospace/pr-reviewer-action/issues/1001)) ([9ef0c65](https://github.com/misospace/pr-reviewer-action/commit/9ef0c656720c26ea4640459d7745485b349acb59))
* **routing:** drop direct-smart pre-routing ([#965](https://github.com/misospace/pr-reviewer-action/issues/965)) ([200ef91](https://github.com/misospace/pr-reviewer-action/commit/200ef916496962e887e3a77fc52d57154618e1fc))
* **routing:** drop direct-smart pre-routing ([#965](https://github.com/misospace/pr-reviewer-action/issues/965)) ([bbea21c](https://github.com/misospace/pr-reviewer-action/commit/bbea21cbd87325941cebdc82d4e7dad9004267d3))
* **routing:** encode primary-only first pass in code ([735f664](https://github.com/misospace/pr-reviewer-action/commit/735f6647a62d6e11fbe86e68f60f7480387b36aa))
* **routing:** prebuild smart corpus for escalation ([f1070f2](https://github.com/misospace/pr-reviewer-action/commit/f1070f25732160bc024deb9c699343d1fcddfd56))
* **verdict:** verification asks never block a PR ([#986](https://github.com/misospace/pr-reviewer-action/issues/986)) ([9b488d4](https://github.com/misospace/pr-reviewer-action/commit/9b488d492d60e4f26a2ea781afddc832ac887a4f))


### Chores

* remove the retired parity/snapshot harness ([#983](https://github.com/misospace/pr-reviewer-action/issues/983)) ([cbc8f47](https://github.com/misospace/pr-reviewer-action/commit/cbc8f47867e13626f58ce96f9a4ec467d9139c57))

## [3.3.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.2.0...source-v3.3.0) (2026-10-05)


### Features

* **rereview:** /ai-review comment command to force a re-review ([#914](https://github.com/misospace/pr-reviewer-action/issues/914)) ([#952](https://github.com/misospace/pr-reviewer-action/issues/952)) ([9e7519b](https://github.com/misospace/pr-reviewer-action/commit/9e7519b877c80b9b1b51ddcc14100f95b37efb33))


### Bug Fixes

* **precheck:** recognize Addresses and scope past-tense closing keywords ([#953](https://github.com/misospace/pr-reviewer-action/issues/953)) ([#956](https://github.com/misospace/pr-reviewer-action/issues/956)) ([5a659f7](https://github.com/misospace/pr-reviewer-action/commit/5a659f7b9578a80a671325d782ca400eee8e5e92))
* **requirement-trace:** require strong subject evidence for scope ([#957](https://github.com/misospace/pr-reviewer-action/issues/957)) ([#958](https://github.com/misospace/pr-reviewer-action/issues/958)) ([bcae3d3](https://github.com/misospace/pr-reviewer-action/commit/bcae3d3d68f245c7ad9206936c7a079a19412448))
* **test:** list the dogfood context-window inputs as overrides ([#951](https://github.com/misospace/pr-reviewer-action/issues/951)) ([f32389b](https://github.com/misospace/pr-reviewer-action/commit/f32389b899ca0a9970e45a7efda42b122a68ec10))
* **v3:** split trace gap from execution gap ([#954](https://github.com/misospace/pr-reviewer-action/issues/954)) ([#955](https://github.com/misospace/pr-reviewer-action/issues/955)) ([f891b14](https://github.com/misospace/pr-reviewer-action/commit/f891b14d2529f15fcbb0c69f38b8e8ae6a06327b))


### Chores

* **ai-review:** declare dogfood context windows ([#949](https://github.com/misospace/pr-reviewer-action/issues/949)) ([69788e1](https://github.com/misospace/pr-reviewer-action/commit/69788e1337a09b0c6b2e988d9d46a5501ac8b1c8))

## [3.2.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.1.0...source-v3.2.0) (2026-10-03)


### Features

* **build:** stamp action version into the engine line and marker ([#941](https://github.com/misospace/pr-reviewer-action/issues/941)) ([c0721cf](https://github.com/misospace/pr-reviewer-action/commit/c0721cf7af5d838f99ab0d16a8a7d4de788fe6b9))
* **config:** define the operator instance/repo config and adoption contract ([#946](https://github.com/misospace/pr-reviewer-action/issues/946)) ([1529026](https://github.com/misospace/pr-reviewer-action/commit/1529026b19fde60b70402a43dc8998b8f7f43bba))
* **context:** derive context budgets from each tier's declared window ([#923](https://github.com/misospace/pr-reviewer-action/issues/923)) ([3ef1fd2](https://github.com/misospace/pr-reviewer-action/commit/3ef1fd2c87c817047fc79b1df7679bd3df80ae34))
* **v3:** add Tangled Bobbin read client and canonical pull resolver ([#584](https://github.com/misospace/pr-reviewer-action/issues/584)) ([#854](https://github.com/misospace/pr-reviewer-action/issues/854)) ([4899ece](https://github.com/misospace/pr-reviewer-action/commit/4899ece12cc6c345edccf45e379cc068cac7f3f2))


### Bug Fixes

* **action:** log the precheck skip reason and write a step summary line ([#944](https://github.com/misospace/pr-reviewer-action/issues/944)) ([69a91d7](https://github.com/misospace/pr-reviewer-action/commit/69a91d7139573bf5d61778ac2e9d6ad1236cc802)), closes [#903](https://github.com/misospace/pr-reviewer-action/issues/903)
* **claims:** whole-sentence claim units, body-claim priority, item enumeration ([#939](https://github.com/misospace/pr-reviewer-action/issues/939)) ([a625193](https://github.com/misospace/pr-reviewer-action/commit/a625193be1c2ced7f8b4783fdff6d1de97179951)), closes [#898](https://github.com/misospace/pr-reviewer-action/issues/898)
* **classification:** classify image-digest-only manifest refreshes ([#909](https://github.com/misospace/pr-reviewer-action/issues/909)) ([#925](https://github.com/misospace/pr-reviewer-action/issues/925)) ([7f6ab64](https://github.com/misospace/pr-reviewer-action/commit/7f6ab644a3ebcced52fccf252ede51ec6976f462))
* **deps:** update dependency @types/node (24.19.0 → 24.19.1) ([#936](https://github.com/misospace/pr-reviewer-action/issues/936)) ([0562534](https://github.com/misospace/pr-reviewer-action/commit/0562534f861fc5178f47e37700ae6d802c766f0f))
* **eval:** carry env-only stage knobs so blind replays really skip human reviews ([#928](https://github.com/misospace/pr-reviewer-action/issues/928)) ([#929](https://github.com/misospace/pr-reviewer-action/issues/929)) ([14900d9](https://github.com/misospace/pr-reviewer-action/commit/14900d9fcfee89382df2d84ac146b5555d7d8d1a))
* **requirement-trace:** scope the trace to relevant requirements ([#937](https://github.com/misospace/pr-reviewer-action/issues/937)) ([b0a3d6e](https://github.com/misospace/pr-reviewer-action/commit/b0a3d6ed0b59b2eb931774a8717ffc535e9339d6))
* **review:** bound the availability-fallback corpus by the declared fallback capacity ([#942](https://github.com/misospace/pr-reviewer-action/issues/942)) ([0162197](https://github.com/misospace/pr-reviewer-action/commit/0162197f463a9f03d4826c4e8e0fec95c7080b5c))
* **review:** use selected model for direct smart routes ([#933](https://github.com/misospace/pr-reviewer-action/issues/933)) ([d5923ee](https://github.com/misospace/pr-reviewer-action/commit/d5923ee63dd161953b48a4e68e69f2a1abbdf2e4))
* **test:** stop the semantic fixture racing git's background gc ([#920](https://github.com/misospace/pr-reviewer-action/issues/920)) ([#945](https://github.com/misospace/pr-reviewer-action/issues/945)) ([19f0f6b](https://github.com/misospace/pr-reviewer-action/commit/19f0f6b4dd554851a1899f5d1a6a4a9d8f513b4c))
* **tools:** credit changed files whose full diff is already in the review corpus ([#930](https://github.com/misospace/pr-reviewer-action/issues/930)) ([0a5c700](https://github.com/misospace/pr-reviewer-action/commit/0a5c7002d31dee14fc923a11086d447f824449b0))
* **tools:** gh_api decodes Contents API files instead of returning truncated base64 ([#926](https://github.com/misospace/pr-reviewer-action/issues/926)) ([d1fdbd4](https://github.com/misospace/pr-reviewer-action/commit/d1fdbd4fc6e0d6579000ab615538d9b2b4fd613c))
* **tools:** mask repo_contents files before truncating ([#943](https://github.com/misospace/pr-reviewer-action/issues/943)) ([861a326](https://github.com/misospace/pr-reviewer-action/commit/861a3262aada2b3573c2f475455cfc5d9fff89fa))


### Chores

* **action:** refresh the Marketplace listing metadata ([#918](https://github.com/misospace/pr-reviewer-action/issues/918)) ([554500d](https://github.com/misospace/pr-reviewer-action/commit/554500d6ab81e9c8f01981693cbce8fb8cef59de))


### Documentation

* split the README into focused pages and generate the inputs reference ([#917](https://github.com/misospace/pr-reviewer-action/issues/917)) ([93118c6](https://github.com/misospace/pr-reviewer-action/commit/93118c6f2ac2d7096f930833f25cdc69beb91513))

## [3.1.0](https://github.com/misospace/pr-reviewer-action/compare/source-v3.0.1...source-v3.1.0) (2026-10-01)


### Features

* **tools:** raise the native-loop budget and report a real cache hit ratio ([#911](https://github.com/misospace/pr-reviewer-action/issues/911)) ([bf937d0](https://github.com/misospace/pr-reviewer-action/commit/bf937d011786fc9c45a5be56220ed17489bd6648))

## [3.0.1](https://github.com/misospace/pr-reviewer-action/compare/source-v3.0.0...source-v3.0.1) (2026-09-30)


### Bug Fixes

* **release:** track a source-vX.Y.Z anchor so release-please finds the last release ([#907](https://github.com/misospace/pr-reviewer-action/issues/907)) ([443bf19](https://github.com/misospace/pr-reviewer-action/commit/443bf1998d61b87c47070103ccd84bee4582af5e))
* **v3:** read system-prompt-file from the base ref, not the run artifact dir ([#905](https://github.com/misospace/pr-reviewer-action/issues/905)) ([de5c628](https://github.com/misospace/pr-reviewer-action/commit/de5c628a9a73ce9cf27a5999e8f62be76364d33d))

## [3.0.0](https://github.com/misospace/pr-reviewer-action/compare/v2.5.0...v3.0.0) (2026-09-30)


### ⚠ BREAKING CHANGES

* **review:** remove incremental-only escalation and review metadata state ([#618](https://github.com/misospace/pr-reviewer-action/issues/618)) (#645)
* **review:** remove carried findings and cross-run incremental evidence state ([#617](https://github.com/misospace/pr-reviewer-action/issues/617)) (#644)
* **review:** `review_scope`, `escalate_on_dirty_baseline`, `effective_review_scope`, `previous_head_sha`, and `baseline_clean` are removed; there is no replacement.

### Features

* **ci:** privilege-separated AI review for fork PRs ([#748](https://github.com/misospace/pr-reviewer-action/issues/748)) ([76d9baf](https://github.com/misospace/pr-reviewer-action/commit/76d9baf66fb266a8703893983b4efe11c072f410))
* **context:** anchor edits to their enclosing function ([#790](https://github.com/misospace/pr-reviewer-action/issues/790)) ([14a7cff](https://github.com/misospace/pr-reviewer-action/commit/14a7cffb45fc35aba3736ef6fcbce6523c1530bb))
* **context:** consumers of changed keys and referenced counterparts ([#795](https://github.com/misospace/pr-reviewer-action/issues/795)) ([6376583](https://github.com/misospace/pr-reviewer-action/commit/63765835070a1093318f5df608d4809d956a105a))
* **context:** current PR metadata outranks earlier discussion ([#812](https://github.com/misospace/pr-reviewer-action/issues/812)) ([f52f196](https://github.com/misospace/pr-reviewer-action/commit/f52f1966c39882bc3ab6d797a3bdeaaabf2c5353))
* **deep-review:** classifier-driven auto role selection ([#633](https://github.com/misospace/pr-reviewer-action/issues/633)) ([#655](https://github.com/misospace/pr-reviewer-action/issues/655)) ([3a1ea6f](https://github.com/misospace/pr-reviewer-action/commit/3a1ea6fdc9d7ff4a73b050393c635bb79ab37bdd))
* **deps:** update dependency @types/node (24.13.6 → 24.19.0) ([#760](https://github.com/misospace/pr-reviewer-action/issues/760)) ([77203aa](https://github.com/misospace/pr-reviewer-action/commit/77203aa9f27c64c990b02cf9e0ced5ed2c5b167a))
* **deps:** update dependency esbuild (0.25.5 → 0.28.2) ([#693](https://github.com/misospace/pr-reviewer-action/issues/693)) ([3f6bfbf](https://github.com/misospace/pr-reviewer-action/commit/3f6bfbfd8e75fadd46c82e08a0362241b1d1c196))
* **deps:** update dependency typescript (5.8.3 → 7.0.2) ([#696](https://github.com/misospace/pr-reviewer-action/issues/696)) ([1327d75](https://github.com/misospace/pr-reviewer-action/commit/1327d753cb46f8b91ec8da57294458c5a044248f))
* **eval:** blind adjudication tool for real-PR recall ([#841](https://github.com/misospace/pr-reviewer-action/issues/841)) ([#864](https://github.com/misospace/pr-reviewer-action/issues/864)) ([7dd6fcb](https://github.com/misospace/pr-reviewer-action/commit/7dd6fcbcfeaafc1d82139463304d481a35e1167b))
* **eval:** counterexample-falsification scoring and fixtures ([#757](https://github.com/misospace/pr-reviewer-action/issues/757)) ([#758](https://github.com/misospace/pr-reviewer-action/issues/758)) ([aaeac1f](https://github.com/misospace/pr-reviewer-action/commit/aaeac1fc70bd9275411b2aed264c5feb936842d3))
* **evals:** A/B specialist execution shapes ([#635](https://github.com/misospace/pr-reviewer-action/issues/635)) ([#691](https://github.com/misospace/pr-reviewer-action/issues/691)) ([ae8bb25](https://github.com/misospace/pr-reviewer-action/commit/ae8bb258026d878e0e30a7d12bb4a206c62a27a9))
* **evals:** add historical semantic regression corpus ([#627](https://github.com/misospace/pr-reviewer-action/issues/627)) ([#646](https://github.com/misospace/pr-reviewer-action/issues/646)) ([f86bf2c](https://github.com/misospace/pr-reviewer-action/commit/f86bf2cfb06fb9346d30aae575200cc1a017310a))
* **evals:** add PR [#654](https://github.com/misospace/pr-reviewer-action/issues/654) execution-boundary fixtures ([#659](https://github.com/misospace/pr-reviewer-action/issues/659)) ([#664](https://github.com/misospace/pr-reviewer-action/issues/664)) ([894f092](https://github.com/misospace/pr-reviewer-action/commit/894f092f2d4c5df00af68abbb153e720c1015299))
* **evals:** harvest maintainer findings into the human-findings corpus ([#798](https://github.com/misospace/pr-reviewer-action/issues/798)) ([#800](https://github.com/misospace/pr-reviewer-action/issues/800)) ([4ad14e8](https://github.com/misospace/pr-reviewer-action/commit/4ad14e86a7a455b0ae9ae4e382400ce003119279))
* **evals:** real-PR recall corpus ([#782](https://github.com/misospace/pr-reviewer-action/issues/782)) ([ea7649d](https://github.com/misospace/pr-reviewer-action/commit/ea7649dbc848754f6e8d25e75319acc0eff995f0))
* **platform:** resolve tangled platform and normalize Spindle runtime context ([#793](https://github.com/misospace/pr-reviewer-action/issues/793)) ([b8b1aa8](https://github.com/misospace/pr-reviewer-action/commit/b8b1aa85823f41548115549c049c930e09c75dc3))
* **publish:** resolve review threads of superseded managed reviews ([#769](https://github.com/misospace/pr-reviewer-action/issues/769)) ([6f5813a](https://github.com/misospace/pr-reviewer-action/commit/6f5813a42b0f418110abeaeb85f561218c8edcd6))
* **requirements:** harness-authored verification obligations in the ledger ([#796](https://github.com/misospace/pr-reviewer-action/issues/796)) ([#818](https://github.com/misospace/pr-reviewer-action/issues/818)) ([2a0d088](https://github.com/misospace/pr-reviewer-action/commit/2a0d08894bbf37d8ba61caf601bb7bf5490b2360))
* **review:** add failure-path contract auditing to the correctness pass ([#648](https://github.com/misospace/pr-reviewer-action/issues/648)) ([ad79a2b](https://github.com/misospace/pr-reviewer-action/commit/ad79a2b101b225fa5a275574269051061dbe0376))
* **review:** budget and shape requests per tier ([#668](https://github.com/misospace/pr-reviewer-action/issues/668)) ([08a05b3](https://github.com/misospace/pr-reviewer-action/commit/08a05b3b440de81d302fe4b612731e06bb8d608b))
* **review:** gate unknown requirements ([#647](https://github.com/misospace/pr-reviewer-action/issues/647)) ([49190cb](https://github.com/misospace/pr-reviewer-action/commit/49190cb300518881935e8b2b1eb218f15ab71292))
* **review:** give smart escalation native tools ([#665](https://github.com/misospace/pr-reviewer-action/issues/665)) ([9334f02](https://github.com/misospace/pr-reviewer-action/commit/9334f02473d4cfa4745fff139be0a9707b3cd650))
* **review:** independent specialist corpus and output budget ([#632](https://github.com/misospace/pr-reviewer-action/issues/632)) ([#652](https://github.com/misospace/pr-reviewer-action/issues/652)) ([082cf92](https://github.com/misospace/pr-reviewer-action/commit/082cf920bed81c6f1467592d8545829cb8bbca70))
* **review:** make must_check a typed review obligation ([#750](https://github.com/misospace/pr-reviewer-action/issues/750)) ([#755](https://github.com/misospace/pr-reviewer-action/issues/755)) ([5900cfc](https://github.com/misospace/pr-reviewer-action/commit/5900cfc0b5f39f17e39901ae9b002672c11e3550))
* **review:** overlap specialist passes with CI gating ([#634](https://github.com/misospace/pr-reviewer-action/issues/634)) ([#654](https://github.com/misospace/pr-reviewer-action/issues/654)) ([38b79bb](https://github.com/misospace/pr-reviewer-action/commit/38b79bb3c927ddb608b1cc4b66f4cb733c1ae8ff))
* **review:** state outstanding human change requests in every review ([#774](https://github.com/misospace/pr-reviewer-action/issues/774)) ([73246dd](https://github.com/misospace/pr-reviewer-action/commit/73246ddffa1ca100ce69b836c4f54ca5f2f05d94))
* **review:** unresolved review threads as review context with dispositions ([#770](https://github.com/misospace/pr-reviewer-action/issues/770)) ([1591146](https://github.com/misospace/pr-reviewer-action/commit/15911464c1e32b23b093a6cb9974264f59a072ab))
* **routing:** make post-primary smart escalation reviewer-requested only ([#721](https://github.com/misospace/pr-reviewer-action/issues/721)) ([#743](https://github.com/misospace/pr-reviewer-action/issues/743)) ([9c13356](https://github.com/misospace/pr-reviewer-action/commit/9c133568e7bb6a62b6b8c19820bda367211c21cc))
* **tools:** per-tier request budget inputs ([#768](https://github.com/misospace/pr-reviewer-action/issues/768)) ([3da29c5](https://github.com/misospace/pr-reviewer-action/commit/3da29c551b8ac17ee300c8c77a2c67024d3978f0))
* **tools:** stop rationing tool-loop evidence gathering ([#794](https://github.com/misospace/pr-reviewer-action/issues/794)) ([#797](https://github.com/misospace/pr-reviewer-action/issues/797)) ([373529e](https://github.com/misospace/pr-reviewer-action/commit/373529e455fa9047f3cd14b6fa6fc61b7e52002c))
* **tools:** structured budget telemetry for the native loop ([#709](https://github.com/misospace/pr-reviewer-action/issues/709)) ([7c26e6d](https://github.com/misospace/pr-reviewer-action/commit/7c26e6da2b1908268e2fb544c0ac4731059fcccf))
* **tools:** tier-aware, exhaustion-aware native-loop request budgets ([#707](https://github.com/misospace/pr-reviewer-action/issues/707)) ([e2ca972](https://github.com/misospace/pr-reviewer-action/commit/e2ca972cc764fc8715518169acc5bf5bf4aa5be7))
* **transport:** bound v3 model response buffering ([#745](https://github.com/misospace/pr-reviewer-action/issues/745)) ([#754](https://github.com/misospace/pr-reviewer-action/issues/754)) ([55b5762](https://github.com/misospace/pr-reviewer-action/commit/55b5762d8fca63dc3274bc64a9cc9df6067dc12d))
* **v3:** CI and specialists gate workloads ([#807](https://github.com/misospace/pr-reviewer-action/issues/807)) ([c504e51](https://github.com/misospace/pr-reviewer-action/commit/c504e51c4f19afca2ff3069b23a1e7b8017ae976))
* **v3:** clamp max_tokens to the provider's stated cap and retry once ([#825](https://github.com/misospace/pr-reviewer-action/issues/825)) ([7ba3463](https://github.com/misospace/pr-reviewer-action/commit/7ba34634b6f3522dff828f1935007356ea09b3d5))
* **v3:** consistent re-reviews: CI-aware skip and resolved-blocker gate ([#812](https://github.com/misospace/pr-reviewer-action/issues/812)) ([#817](https://github.com/misospace/pr-reviewer-action/issues/817)) ([6fcbe1e](https://github.com/misospace/pr-reviewer-action/commit/6fcbe1e04e5a1b1e587349dd59d613f83532f85d))
* **v3:** define kebab-case action contract ([#687](https://github.com/misospace/pr-reviewer-action/issues/687)) ([95c4039](https://github.com/misospace/pr-reviewer-action/commit/95c4039501bb01333543c00e67f9799929d62013))
* **v3:** deterministic context producers ([#805](https://github.com/misospace/pr-reviewer-action/issues/805)) ([eea90ba](https://github.com/misospace/pr-reviewer-action/commit/eea90ba9c0ebbc3effb1877d5700c4453edf08d6))
* **v3:** end-to-end TypeScript orchestrator and v2 shadow comparison ([#809](https://github.com/misospace/pr-reviewer-action/issues/809)) ([#814](https://github.com/misospace/pr-reviewer-action/issues/814)) ([d48b4f2](https://github.com/misospace/pr-reviewer-action/commit/d48b4f2f39246253bffb093cd57ede6dbed4fcb0))
* **v3:** evidence providers, SARIF, image transport ([#806](https://github.com/misospace/pr-reviewer-action/issues/806)) ([4777297](https://github.com/misospace/pr-reviewer-action/commit/47772971a30b8e4cc31651de399f23710ff6f588))
* **v3:** make harness obligations opt-in ([#796](https://github.com/misospace/pr-reviewer-action/issues/796)) ([#831](https://github.com/misospace/pr-reviewer-action/issues/831)) ([b7a6db4](https://github.com/misospace/pr-reviewer-action/commit/b7a6db46d72b13c193d8fc639588ac8eb2e344f7))
* **v3:** migrate classification, role selection, and requirement ledger to TypeScript ([#675](https://github.com/misospace/pr-reviewer-action/issues/675)) ([#708](https://github.com/misospace/pr-reviewer-action/issues/708)) ([39aa503](https://github.com/misospace/pr-reviewer-action/commit/39aa503cc736d45bfae9caeee22769d675ba558e))
* **v3:** migrate enforcement, managed metadata, publishing, and outputs ([#680](https://github.com/misospace/pr-reviewer-action/issues/680)) ([#778](https://github.com/misospace/pr-reviewer-action/issues/778)) ([db45c7e](https://github.com/misospace/pr-reviewer-action/commit/db45c7eeb5e4ad700bbeadf923aa82ece42ad872))
* **v3:** migrate platform adapters and precheck path to TypeScript ([#674](https://github.com/misospace/pr-reviewer-action/issues/674)) ([#705](https://github.com/misospace/pr-reviewer-action/issues/705)) ([567977e](https://github.com/misospace/pr-reviewer-action/commit/567977e0452b63222c09a740bf6fc5694b8e6a49))
* **v3:** migrate remaining [#675](https://github.com/misospace/pr-reviewer-action/issues/675) context scope to TypeScript ([#716](https://github.com/misospace/pr-reviewer-action/issues/716)) ([ff47ef3](https://github.com/misospace/pr-reviewer-action/commit/ff47ef36c68a4dd71a263a959e729bca5aa5c873))
* **v3:** opt-in claim falsification pass ([#785](https://github.com/misospace/pr-reviewer-action/issues/785)) ([#786](https://github.com/misospace/pr-reviewer-action/issues/786)) ([e95fbe6](https://github.com/misospace/pr-reviewer-action/commit/e95fbe614b59afc01d3f3f8883289fbf926e5ab6))
* **v3:** platform read seams ([#803](https://github.com/misospace/pr-reviewer-action/issues/803)) ([1e9dd0c](https://github.com/misospace/pr-reviewer-action/commit/1e9dd0c6f58abeb57b94fed0fac824a28f454e4b))
* **v3:** port change_anchors ([#802](https://github.com/misospace/pr-reviewer-action/issues/802)) ([7236aa4](https://github.com/misospace/pr-reviewer-action/commit/7236aa4b278f91646247583155ea188f55b8ac2d))
* **v3:** port corpus assembly to TypeScript ([#676](https://github.com/misospace/pr-reviewer-action/issues/676)) ([#746](https://github.com/misospace/pr-reviewer-action/issues/746)) ([37242e2](https://github.com/misospace/pr-reviewer-action/commit/37242e2721bee599e018da2d29969b9f9278268b))
* **v3:** port routing, escalation, conversation, and native tool loop ([#678](https://github.com/misospace/pr-reviewer-action/issues/678)) ([#761](https://github.com/misospace/pr-reviewer-action/issues/761)) ([7137b88](https://github.com/misospace/pr-reviewer-action/commit/7137b88e0e5874ba474d18936107ed52b70667ed))
* **v3:** port the deep-review specialists logic ([#776](https://github.com/misospace/pr-reviewer-action/issues/776)) ([#780](https://github.com/misospace/pr-reviewer-action/issues/780)) ([08bd1d1](https://github.com/misospace/pr-reviewer-action/commit/08bd1d10e14a658055a268d89ba9ca09283f9a57))
* **v3:** port the model call layer to typescript ([#703](https://github.com/misospace/pr-reviewer-action/issues/703)) ([309aabf](https://github.com/misospace/pr-reviewer-action/commit/309aabfd6fec55b226908094fcc534116c5e6d83))
* **v3:** production cutover to the TypeScript runtime ([#706](https://github.com/misospace/pr-reviewer-action/issues/706)) ([#815](https://github.com/misospace/pr-reviewer-action/issues/815)) ([f94bef8](https://github.com/misospace/pr-reviewer-action/commit/f94bef828391c9662da39a473d487e87576939b7))
* **v3:** prompt and message layer ([#804](https://github.com/misospace/pr-reviewer-action/issues/804)) ([ebb231a](https://github.com/misospace/pr-reviewer-action/commit/ebb231a206dfaa16d0e17db81ea57d22a24acdfc))
* **v3:** record tool-budget provenance in telemetry and the review marker ([#847](https://github.com/misospace/pr-reviewer-action/issues/847)) ([#865](https://github.com/misospace/pr-reviewer-action/issues/865)) ([c794392](https://github.com/misospace/pr-reviewer-action/commit/c794392e6062d8c92fc9b0a212ebefe407f4887a))
* **v3:** repository config, trim dead inputs ([#784](https://github.com/misospace/pr-reviewer-action/issues/784)) ([3cbfe6b](https://github.com/misospace/pr-reviewer-action/commit/3cbfe6b386500bc808108f98df7df2c8dbbbc66f))
* **v3:** scaffold typed runtime ([#689](https://github.com/misospace/pr-reviewer-action/issues/689)) ([77736bf](https://github.com/misospace/pr-reviewer-action/commit/77736bfb50636d9ec27b9278800db7f685968567))
* **v3:** size-scaled tool budget and honest partial coverage ([#810](https://github.com/misospace/pr-reviewer-action/issues/810)) ([#813](https://github.com/misospace/pr-reviewer-action/issues/813)) ([eec5bc7](https://github.com/misospace/pr-reviewer-action/commit/eec5bc72250ec8c1f488241d0254f54376b644e2))
* **v3:** SSRF-safe linked-source fetch and render ([#808](https://github.com/misospace/pr-reviewer-action/issues/808)) ([5ca8d80](https://github.com/misospace/pr-reviewer-action/commit/5ca8d803501c96d70cfe1fea06e7f53b7adf8d06))
* **v3:** strict verdict derived from open findings and coverage ([#811](https://github.com/misospace/pr-reviewer-action/issues/811)) ([#816](https://github.com/misospace/pr-reviewer-action/issues/816)) ([bf9ec54](https://github.com/misospace/pr-reviewer-action/commit/bf9ec5415c9f07117591e164306115664001c438))
* **v3:** tag findings outside the diff ([#781](https://github.com/misospace/pr-reviewer-action/issues/781)) ([9c9b103](https://github.com/misospace/pr-reviewer-action/commit/9c9b103fbda39e32912573bdbb17ba09905a7939))
* **v3:** thread re-emission keeps original severity; current metadata outranks earlier discussion ([#812](https://github.com/misospace/pr-reviewer-action/issues/812)) ([d21dc7d](https://github.com/misospace/pr-reviewer-action/commit/d21dc7d315545de7370956454b219947f65cb889))
* **v3:** typed gates, evidence, and lifecycle ([#717](https://github.com/misospace/pr-reviewer-action/issues/717)) ([709bb6f](https://github.com/misospace/pr-reviewer-action/commit/709bb6f4217ae26c8fecb016b9e4f03d859cdc5b))
* **verdict:** coverage, docs and style findings cannot block on their own ([#772](https://github.com/misospace/pr-reviewer-action/issues/772)) ([66cef8a](https://github.com/misospace/pr-reviewer-action/commit/66cef8a0dd21406810a0b51a9e814ae811a4a452))
* **verdict:** decisive finding first ([#773](https://github.com/misospace/pr-reviewer-action/issues/773)) ([6ac94c5](https://github.com/misospace/pr-reviewer-action/commit/6ac94c560c1adfd36090b326bfe0967565d87ecc))


### Bug Fixes

* **ci:** wall-bound GitHub gh api polling attempts ([#688](https://github.com/misospace/pr-reviewer-action/issues/688)) ([d6889b4](https://github.com/misospace/pr-reviewer-action/commit/d6889b42652dfe405454075b1eba8830379d847d))
* **classifier:** require a real untrusted-path surface for path handling ([#756](https://github.com/misospace/pr-reviewer-action/issues/756)) ([a3abef6](https://github.com/misospace/pr-reviewer-action/commit/a3abef68e916532643d6c8e8342f7678ad379721))
* **classifier:** stop misclassifying module imports as path handling ([#720](https://github.com/misospace/pr-reviewer-action/issues/720)) ([9931ac6](https://github.com/misospace/pr-reviewer-action/commit/9931ac6276db3d654824b051494db91d00ab02ec))
* **dogfood:** exercise all specialist roles ([#667](https://github.com/misospace/pr-reviewer-action/issues/667)) ([702675e](https://github.com/misospace/pr-reviewer-action/commit/702675e074abfb7a0c08bcbdf1f8d4a7646bb8e5))
* **dogfood:** make the v3 shadow actually run ([#819](https://github.com/misospace/pr-reviewer-action/issues/819)) ([91df3a0](https://github.com/misospace/pr-reviewer-action/commit/91df3a0e1ab01085e3bcfdf26105542ed890948c))
* **enforcement:** run thread settlement and carry original severity ([#812](https://github.com/misospace/pr-reviewer-action/issues/812)) ([7a7a35b](https://github.com/misospace/pr-reviewer-action/commit/7a7a35b6de5c2f03e8c9ee0eff433a26938f2385))
* **eval:** fail closed on an unusable pinned file manifest ([#833](https://github.com/misospace/pr-reviewer-action/issues/833)) ([ed873b2](https://github.com/misospace/pr-reviewer-action/commit/ed873b2dcfc4557d5424950b88331fe0bc9943d7))
* **eval:** fixtures are same-repo PRs; configurable review timeout ([#771](https://github.com/misospace/pr-reviewer-action/issues/771)) ([645feb6](https://github.com/misospace/pr-reviewer-action/commit/645feb60365e8b0545cc0e0d7f12026e0eec0eb0))
* **eval:** key adjudication scenarios by corpus entry id ([#893](https://github.com/misospace/pr-reviewer-action/issues/893)) ([#894](https://github.com/misospace/pr-reviewer-action/issues/894)) ([c5c1024](https://github.com/misospace/pr-reviewer-action/commit/c5c1024a09eb64c6eaa8d01abca13ee656da8228))
* **eval:** real-PR runs-per-mode, longer review timeout, bad corpus pin ([#860](https://github.com/misospace/pr-reviewer-action/issues/860)) ([062c498](https://github.com/misospace/pr-reviewer-action/commit/062c498b9bc8ca14611f833757bc79ccbbd54715))
* **eval:** seed pinned replays' file list from the pinned diff ([6cc1113](https://github.com/misospace/pr-reviewer-action/commit/6cc1113c165432bf9ca40ae41b259f2d8f6ed945))
* **eval:** seed pinned replays' file list from the pinned diff ([#833](https://github.com/misospace/pr-reviewer-action/issues/833)) ([c3db3c0](https://github.com/misospace/pr-reviewer-action/commit/c3db3c02ab4d6f7a08d8f101d4e48041f8b17420))
* **evals:** fail eval-harness when every run errors ([#714](https://github.com/misospace/pr-reviewer-action/issues/714)) ([05aaafe](https://github.com/misospace/pr-reviewer-action/commit/05aaafee26f714451a4efd9889dab61ffd59adba))
* **evals:** harvester review follow-ups ([#801](https://github.com/misospace/pr-reviewer-action/issues/801)) ([88b94fc](https://github.com/misospace/pr-reviewer-action/commit/88b94fc9f47c5cd0a92365eaa8252e52dec0eb03))
* **evals:** retain diffs for specialists fixtures ([#713](https://github.com/misospace/pr-reviewer-action/issues/713)) ([fd4d8cd](https://github.com/misospace/pr-reviewer-action/commit/fd4d8cd402dbb2ee4929d9ee707171f388ee9423))
* **evals:** triage the 13 anchor-check flags from [#861](https://github.com/misospace/pr-reviewer-action/issues/861) ([#877](https://github.com/misospace/pr-reviewer-action/issues/877)) ([60dbe1a](https://github.com/misospace/pr-reviewer-action/commit/60dbe1abd78193d20990c52b3669eb24e44e1b2e))
* **eval:** weekly summary reads per-mode rates from mode_summary ([#715](https://github.com/misospace/pr-reviewer-action/issues/715)) ([#744](https://github.com/misospace/pr-reviewer-action/issues/744)) ([4b17206](https://github.com/misospace/pr-reviewer-action/commit/4b17206388a96843cca204cee4d176a4da84f771))
* **image:** validate registry repository paths ([#724](https://github.com/misospace/pr-reviewer-action/issues/724)) ([864ffc1](https://github.com/misospace/pr-reviewer-action/commit/864ffc1a1bf8066b38a6cc328deda9422673f23c))
* keep reviewed checkout off python sys.path ([#788](https://github.com/misospace/pr-reviewer-action/issues/788)) ([4c630a5](https://github.com/misospace/pr-reviewer-action/commit/4c630a5ba2d385b17f1f7bf9bd7d536ce36ace62))
* **model:** guarantee at least one call attempt per tier ([#887](https://github.com/misospace/pr-reviewer-action/issues/887)) ([55eeaf8](https://github.com/misospace/pr-reviewer-action/commit/55eeaf802423cfaeaff1446f659e0d262d76a1ed))
* **native-loop:** consume recoverable verdict retry, no duplicate synthesis ([#637](https://github.com/misospace/pr-reviewer-action/issues/637)) ([#651](https://github.com/misospace/pr-reviewer-action/issues/651)) ([345351c](https://github.com/misospace/pr-reviewer-action/commit/345351c2bf2074b5480d574aef500ebe69f82163))
* **platform:** body-edit cutoff via GraphQL lastEditedAt; reapply [#812](https://github.com/misospace/pr-reviewer-action/issues/812) rule post-CI ([7a19eaf](https://github.com/misospace/pr-reviewer-action/commit/7a19eaf66b061511e53068fa8104c2af650a6d52))
* **platform:** one atomic body snapshot per metadata pass ([#812](https://github.com/misospace/pr-reviewer-action/issues/812) review) ([ac09f43](https://github.com/misospace/pr-reviewer-action/commit/ac09f437f50d790af98d706447e76a4fcfb80a3d))
* **platform:** valid PR-thread comment order ([#631](https://github.com/misospace/pr-reviewer-action/issues/631)) ([#649](https://github.com/misospace/pr-reviewer-action/issues/649)) ([d45a273](https://github.com/misospace/pr-reviewer-action/commit/d45a2737b6098bff3369a46d58c8c6911fd9eb6c))
* **precheck:** link issues referenced by PR title and non-closing body forms ([#879](https://github.com/misospace/pr-reviewer-action/issues/879)) ([e481bd6](https://github.com/misospace/pr-reviewer-action/commit/e481bd66de57f8e463a0f3229ca83a8b41175699)), closes [#872](https://github.com/misospace/pr-reviewer-action/issues/872)
* **precheck:** pin config reads to one fd ([#723](https://github.com/misospace/pr-reviewer-action/issues/723)) ([2ab2a3a](https://github.com/misospace/pr-reviewer-action/commit/2ab2a3a5b35ebe5a5e174fdf8399baef195979c8))
* **publish:** keep the endpoint URL out of published reviews ([#836](https://github.com/misospace/pr-reviewer-action/issues/836)) ([7a788da](https://github.com/misospace/pr-reviewer-action/commit/7a788da1bd2017774c66ff985a81469ca5a848f9))
* **redact:** use a non-alphanumeric marker for known-secret masking ([#888](https://github.com/misospace/pr-reviewer-action/issues/888)) ([939e0fc](https://github.com/misospace/pr-reviewer-action/commit/939e0fc35b480615a65f6a64a457c874dcef5cd6))
* **repo-map:** avoid auth filename backtracking ([#722](https://github.com/misospace/pr-reviewer-action/issues/722)) ([d70bc95](https://github.com/misospace/pr-reviewer-action/commit/d70bc952d863de3acd0a2c4216e32468717e4955))
* restore the reviewer's evidence gathering (v2 + v3) ([#759](https://github.com/misospace/pr-reviewer-action/issues/759)) ([339d998](https://github.com/misospace/pr-reviewer-action/commit/339d998b6e521776be51b02b08cb8800c574c4ad))
* **reviewer:** keep sanitizer redaction from garbling committed source ([#880](https://github.com/misospace/pr-reviewer-action/issues/880)) ([791c85f](https://github.com/misospace/pr-reviewer-action/commit/791c85ffdf4ade6f03707842ff943c6ce821f85d))
* **run:** streamed tool calls, tool cwd and specialist artifact root ([#820](https://github.com/misospace/pr-reviewer-action/issues/820)) ([515943e](https://github.com/misospace/pr-reviewer-action/commit/515943e282c2ef893ffaf0a3b7a1bff9abb108bd))
* **standards:** resolve the standards file from the base ref, not PR head ([#890](https://github.com/misospace/pr-reviewer-action/issues/890)) ([59d93f2](https://github.com/misospace/pr-reviewer-action/commit/59d93f2cc237313f328fe0a9fa81ebbe6f1f30af))
* **tests:** clear .test-build and make git operations hermetic ([#858](https://github.com/misospace/pr-reviewer-action/issues/858)) ([27d4b95](https://github.com/misospace/pr-reviewer-action/commit/27d4b9510596b5baba8457e0ff74299b01032009))
* **tool-loop:** honour an empty ai_temperature on native_loop planning turns ([#747](https://github.com/misospace/pr-reviewer-action/issues/747)) ([8f3c0a6](https://github.com/misospace/pr-reviewer-action/commit/8f3c0a68fe42c16bb63b92d230df46e3d1854f09))
* **tooling:** refuse redirects on token-bearing HTTP calls ([#859](https://github.com/misospace/pr-reviewer-action/issues/859)) ([860b56d](https://github.com/misospace/pr-reviewer-action/commit/860b56d6df7a637f92586a533b1bb1951137db25))
* **tools:** keep tool-harness.json valid under redaction and fail closed when unreadable ([#899](https://github.com/misospace/pr-reviewer-action/issues/899)) ([#900](https://github.com/misospace/pr-reviewer-action/issues/900)) ([97f0b0d](https://github.com/misospace/pr-reviewer-action/commit/97f0b0dc0e3e391b96cb10ce42a0748bf303778b))
* **tools:** scale loop round cap with the tool budget ([#895](https://github.com/misospace/pr-reviewer-action/issues/895)) ([#897](https://github.com/misospace/pr-reviewer-action/issues/897)) ([a98bdf5](https://github.com/misospace/pr-reviewer-action/commit/a98bdf5d0925dc9dc43cff85d8e738fe8ad983d2))
* **transport:** surface HTTP status and body detail on model-call errors ([#862](https://github.com/misospace/pr-reviewer-action/issues/862)) ([ec25b3f](https://github.com/misospace/pr-reviewer-action/commit/ec25b3fd72ba2cd31574205ef658d53512de49f9))
* **v3:** mask secrets in model errors carried by a 200 reply ([#868](https://github.com/misospace/pr-reviewer-action/issues/868)) ([#869](https://github.com/misospace/pr-reviewer-action/issues/869)) ([ae72527](https://github.com/misospace/pr-reviewer-action/commit/ae72527ce3f3b5e262b81c06d31de2f3a0cbc82f))
* **v3:** normalize labeled-event shape so ai-review forces a re-review ([#896](https://github.com/misospace/pr-reviewer-action/issues/896)) ([241dd2d](https://github.com/misospace/pr-reviewer-action/commit/241dd2d764be4c0db6f61f57f6fd01666c4a6052))
* **v3:** publish the model-failure notice as request_changes ([#863](https://github.com/misospace/pr-reviewer-action/issues/863)) ([#866](https://github.com/misospace/pr-reviewer-action/issues/866)) ([fb49242](https://github.com/misospace/pr-reviewer-action/commit/fb4924221dada0cc8fe7dc9a669372a3eb526e34))
* **v3:** run never reads artifacts from the PR checkout ([#838](https://github.com/misospace/pr-reviewer-action/issues/838)) ([#870](https://github.com/misospace/pr-reviewer-action/issues/870)) ([6080648](https://github.com/misospace/pr-reviewer-action/commit/60806486eb1f6aee684206ed6655fe8ea143d0da))
* **verdict:** make non-blocking finding categories opt-in ([#775](https://github.com/misospace/pr-reviewer-action/issues/775)) ([1b83be8](https://github.com/misospace/pr-reviewer-action/commit/1b83be80c4c326f6c9ef00d2daaf97b670065afa))
* **verdict:** repair invalid escapes before accepting a partial candidate ([#767](https://github.com/misospace/pr-reviewer-action/issues/767)) ([d9b1a12](https://github.com/misospace/pr-reviewer-action/commit/d9b1a12cbded169dae07a2ebb50646a084879b1d))


### Chores

* clear code-scanning alerts before v3.0.0 ([#891](https://github.com/misospace/pr-reviewer-action/issues/891)) ([6c35674](https://github.com/misospace/pr-reviewer-action/commit/6c35674c53f2dd19065be8ff98e2674f237dece1))
* remove orphaned .candidates.json from repository root ([#822](https://github.com/misospace/pr-reviewer-action/issues/822)) ([#834](https://github.com/misospace/pr-reviewer-action/issues/834)) ([20fd562](https://github.com/misospace/pr-reviewer-action/commit/20fd5623b3d8070d66ce857bdd41cac0aeace4d3))
* **v3:** wave 2 teardown: freeze parity on v2 goldens, delete the remaining v2 code ([#681](https://github.com/misospace/pr-reviewer-action/issues/681)) ([#853](https://github.com/misospace/pr-reviewer-action/issues/853)) ([a8c4d14](https://github.com/misospace/pr-reviewer-action/commit/a8c4d1487fd470b36afb1fe174e349fae18f6694))


### Documentation

* add a v2 to v3 upgrade guide ([#857](https://github.com/misospace/pr-reviewer-action/issues/857)) ([7a018e3](https://github.com/misospace/pr-reviewer-action/commit/7a018e391ea49c65bfe9ec066fec9a811ca9f267))
* **agents:** slim AGENTS.md to durable rules, move detail to docs ([#751](https://github.com/misospace/pr-reviewer-action/issues/751)) ([#753](https://github.com/misospace/pr-reviewer-action/issues/753)) ([85ae3c3](https://github.com/misospace/pr-reviewer-action/commit/85ae3c375cae3ef62bdf77ba139c5f142d8168ab))
* **architecture:** keep three_call specialist shape on benchmark evidence ([#704](https://github.com/misospace/pr-reviewer-action/issues/704)) ([#710](https://github.com/misospace/pr-reviewer-action/issues/710)) ([4403d62](https://github.com/misospace/pr-reviewer-action/commit/4403d62708dd0578d73377a570ebcb6081e1efba))
* **runtime:** choose composite Node boundary ([#682](https://github.com/misospace/pr-reviewer-action/issues/682)) ([3a362a2](https://github.com/misospace/pr-reviewer-action/commit/3a362a2f19ed61a3db2affc1fa62e0620786604e))
* v3 examples and kebab-case input names ([#848](https://github.com/misospace/pr-reviewer-action/issues/848), [#850](https://github.com/misospace/pr-reviewer-action/issues/850), [#851](https://github.com/misospace/pr-reviewer-action/issues/851)) ([#849](https://github.com/misospace/pr-reviewer-action/issues/849)) ([cd0d29c](https://github.com/misospace/pr-reviewer-action/commit/cd0d29ce91d47ed135e3ee619bd3924a5c5ccff6))
* **v3-migration:** record the thread-severity and superseded-discussion change ([04fa6ee](https://github.com/misospace/pr-reviewer-action/commit/04fa6ee8c7eb65a54bc7d254e3cd8dfc06d1d8e6))
* **v3:** plan the v2 teardown file-by-file ([#706](https://github.com/misospace/pr-reviewer-action/issues/706)) ([#827](https://github.com/misospace/pr-reviewer-action/issues/827)) ([61314cc](https://github.com/misospace/pr-reviewer-action/commit/61314cc57a908675d826cbc5a082c812d10a3cbb))


### Refactors

* **action:** dedupe step env blocks into a shared $GITHUB_ENV export ([#653](https://github.com/misospace/pr-reviewer-action/issues/653)) ([00e7b01](https://github.com/misospace/pr-reviewer-action/commit/00e7b0172b38308dce3b1259d4151f195607de9c))
* **review:** collapse the review corpus to one full-PR path ([#643](https://github.com/misospace/pr-reviewer-action/issues/643)) ([ec9e038](https://github.com/misospace/pr-reviewer-action/commit/ec9e038763e804dca2d8539a868026a31861c852)), closes [#616](https://github.com/misospace/pr-reviewer-action/issues/616)
* **review:** remove carried findings and cross-run incremental evidence state ([#617](https://github.com/misospace/pr-reviewer-action/issues/617)) ([#644](https://github.com/misospace/pr-reviewer-action/issues/644)) ([07fb9d4](https://github.com/misospace/pr-reviewer-action/commit/07fb9d4629ff23ee2054e89a80bf87bc72c50bd1))
* **review:** remove incremental-only escalation and review metadata state ([#618](https://github.com/misospace/pr-reviewer-action/issues/618)) ([#645](https://github.com/misospace/pr-reviewer-action/issues/645)) ([a9dde07](https://github.com/misospace/pr-reviewer-action/commit/a9dde07c84b24e0072afad6a80792eaec0c74d74))
* **review:** remove the review-scope selection seam ([#615](https://github.com/misospace/pr-reviewer-action/issues/615)) ([#638](https://github.com/misospace/pr-reviewer-action/issues/638)) ([e2d74c2](https://github.com/misospace/pr-reviewer-action/commit/e2d74c2e9c42765d7a1552fb13d999cfc872ffd6))
* **review:** split render_linked_sources into single-purpose helpers ([#640](https://github.com/misospace/pr-reviewer-action/issues/640)) ([#650](https://github.com/misospace/pr-reviewer-action/issues/650)) ([2af34b8](https://github.com/misospace/pr-reviewer-action/commit/2af34b8f7793eeb7f7237246f4a171fb244830ca))

## [2.5.0](https://github.com/misospace/pr-reviewer-action/compare/v2.4.0...v2.5.0) (2026-09-20)


### Features

* **evals:** specialist-mode eval fixtures and effectiveness telemetry ([#610](https://github.com/misospace/pr-reviewer-action/issues/610)) ([#630](https://github.com/misospace/pr-reviewer-action/issues/630)) ([0b1ce16](https://github.com/misospace/pr-reviewer-action/commit/0b1ce16bad497f80b4ce141ff45ad7fce3d04b8a))
* **review:** add bounded specialist advisory-contract module ([#612](https://github.com/misospace/pr-reviewer-action/issues/612)) ([535f1b3](https://github.com/misospace/pr-reviewer-action/commit/535f1b384b4c245c6b51d57176ceac51510bbc88))
* **review:** add deep-review specialist advisory passes ([#608](https://github.com/misospace/pr-reviewer-action/issues/608)) ([#623](https://github.com/misospace/pr-reviewer-action/issues/623)) ([8b4f314](https://github.com/misospace/pr-reviewer-action/commit/8b4f314e829219e8a583983a21291d2763b02ee9))
* **review:** add requirement ledger with coverage credit ([#624](https://github.com/misospace/pr-reviewer-action/issues/624)) ([#628](https://github.com/misospace/pr-reviewer-action/issues/628)) ([f2e5c3b](https://github.com/misospace/pr-reviewer-action/commit/f2e5c3b9d1b07239692361c1a0daded2c538b6e8))
* **review:** feed specialist leads into final review synthesis ([#609](https://github.com/misospace/pr-reviewer-action/issues/609)) ([#629](https://github.com/misospace/pr-reviewer-action/issues/629)) ([cad7827](https://github.com/misospace/pr-reviewer-action/commit/cad78277c4f294f81f50570ade93258e0527f0fd))
* **tangled:** add ATProto CI session and record client ([#587](https://github.com/misospace/pr-reviewer-action/issues/587)) ([#611](https://github.com/misospace/pr-reviewer-action/issues/611)) ([d3b6fa2](https://github.com/misospace/pr-reviewer-action/commit/d3b6fa2221b277602fb677035391c315f797d48b))

## [2.4.0](https://github.com/misospace/pr-reviewer-action/compare/v2.3.3...v2.4.0) (2026-09-16)


### Features

* **change-anchors:** extract deterministic change anchors from PR diffs ([#582](https://github.com/misospace/pr-reviewer-action/issues/582)) ([fc5f0d4](https://github.com/misospace/pr-reviewer-action/commit/fc5f0d483d1e7c6d21301e63278c22d2790ecb0a))
* **context:** add bounded PR thread context ([#606](https://github.com/misospace/pr-reviewer-action/issues/606)) ([e8cfa01](https://github.com/misospace/pr-reviewer-action/commit/e8cfa0103831821b3e9802926000cbc54f3c30aa))
* **context:** add related code scanner ([#600](https://github.com/misospace/pr-reviewer-action/issues/600)) ([4ce23b8](https://github.com/misospace/pr-reviewer-action/commit/4ce23b8ea71f5e6f9b2653c46f8998e429b0269f))
* **context:** add repository map context ([#599](https://github.com/misospace/pr-reviewer-action/issues/599)) ([219c6fb](https://github.com/misospace/pr-reviewer-action/commit/219c6fb20770fddeeb5241d80ff1e71fc64bd9dd))
* **context:** wire related code into reviews ([#601](https://github.com/misospace/pr-reviewer-action/issues/601)) ([f635ee5](https://github.com/misospace/pr-reviewer-action/commit/f635ee57996614bf79eb64b6cfbcbcede23d410f))
* **evidence:** normalize SARIF findings ([#602](https://github.com/misospace/pr-reviewer-action/issues/602)) ([51e31af](https://github.com/misospace/pr-reviewer-action/commit/51e31af7ad1693008917f17939d55c6ad96b0927))
* **evidence:** wire local SARIF files into the existing evidence pipeline ([#605](https://github.com/misospace/pr-reviewer-action/issues/605)) ([a0651d2](https://github.com/misospace/pr-reviewer-action/commit/a0651d27313ecbd3fa188f28afe0b5185ab0e8d4))
* **git_grep:** add path scoping and explicit result limits ([#596](https://github.com/misospace/pr-reviewer-action/issues/596)) ([baa075b](https://github.com/misospace/pr-reviewer-action/commit/baa075b7a8b3b50d2fb437a12eec239fdedb44c3))
* **publish:** add upstream_link_mode toggle for togithub.com links ([#562](https://github.com/misospace/pr-reviewer-action/issues/562)) ([5e6214a](https://github.com/misospace/pr-reviewer-action/commit/5e6214a5f1ff33d567c71a921bdd2237f903f781)), closes [#561](https://github.com/misospace/pr-reviewer-action/issues/561)
* **repo-map:** add deterministic bounded repository-map builder ([5764321](https://github.com/misospace/pr-reviewer-action/commit/57643211335849d2384c3482da20a38eb86fea4b))
* **tooling:** add bounded find_files tool for filename/path discovery ([#593](https://github.com/misospace/pr-reviewer-action/issues/593)) ([73692b1](https://github.com/misospace/pr-reviewer-action/commit/73692b17f65a237a4c0ff1e808f7d9947a9cdb33))
* **tools:** add bounded list_tree tool for repository discovery ([#566](https://github.com/misospace/pr-reviewer-action/issues/566)) ([9ce0066](https://github.com/misospace/pr-reviewer-action/commit/9ce006684d46e32a7e3a367e3939a2f2abeebca9))
* **tools:** add repo contents reader ([#604](https://github.com/misospace/pr-reviewer-action/issues/604)) ([5de3d65](https://github.com/misospace/pr-reviewer-action/commit/5de3d65647418b45ff231c8f4ac69c8a44c1a9cf))


### Bug Fixes

* **precheck:** fail closed when the [@ai-reviewer](https://github.com/ai-reviewer) dismiss permission check can't run ([#597](https://github.com/misospace/pr-reviewer-action/issues/597)) ([15007ab](https://github.com/misospace/pr-reviewer-action/commit/15007ab1304ee9741dfe50872f7a1b19180359a4))
* **repo-map:** address PR review on three artifact-contract issues ([f7cae56](https://github.com/misospace/pr-reviewer-action/commit/f7cae56af692ef66b22b2c37d99f725ed0daec49)), closes [#569](https://github.com/misospace/pr-reviewer-action/issues/569)


### Chores

* **dogfood:** raise native-loop budget to 4 rounds / 8 requests / 600s ([#594](https://github.com/misospace/pr-reviewer-action/issues/594)) ([56546a1](https://github.com/misospace/pr-reviewer-action/commit/56546a124079064f04940ac4f65f8372fa6871ec)), closes [#565](https://github.com/misospace/pr-reviewer-action/issues/565)

## [2.3.3](https://github.com/misospace/pr-reviewer-action/compare/v2.3.2...v2.3.3) (2026-09-08)


### Bug Fixes

* **action:** read fail_on_request_changes gate verdict from the output context ([#558](https://github.com/misospace/pr-reviewer-action/issues/558)) ([6cfa5bf](https://github.com/misospace/pr-reviewer-action/commit/6cfa5bfa29e68ed426bf943c9072e752eeefa313)), closes [#557](https://github.com/misospace/pr-reviewer-action/issues/557)
* **corpus:** gate the Tool Harness Findings section on harness output ([#560](https://github.com/misospace/pr-reviewer-action/issues/560)) ([243336a](https://github.com/misospace/pr-reviewer-action/commit/243336ad3dc2a9974320365ed15f300284fd6873))

## [2.3.2](https://github.com/misospace/pr-reviewer-action/compare/v2.3.1...v2.3.2) (2026-09-07)


### Bug Fixes

* **config:** let a single-provider configuration start ([#555](https://github.com/misospace/pr-reviewer-action/issues/555)) ([47385d4](https://github.com/misospace/pr-reviewer-action/commit/47385d40fd7488cf822018bcfc9ba380d652f2ce))

## [2.3.1](https://github.com/misospace/pr-reviewer-action/compare/v2.3.0...v2.3.1) (2026-09-05)


### Bug Fixes

* **carry-forward:** propagate needs_full_review so unverifiable carried findings trigger a full review next run ([#551](https://github.com/misospace/pr-reviewer-action/issues/551)) ([845427e](https://github.com/misospace/pr-reviewer-action/commit/845427e4bd4faffc8e64887f5676c537b3e0f678)), closes [#544](https://github.com/misospace/pr-reviewer-action/issues/544)
* **forgejo:** bound gh CLI subprocess calls with a timeout ([#548](https://github.com/misospace/pr-reviewer-action/issues/548)) ([d7f5670](https://github.com/misospace/pr-reviewer-action/commit/d7f5670f19d310f26ff9efae98d7f3fb8bb2fb57)), closes [#537](https://github.com/misospace/pr-reviewer-action/issues/537)
* **forgejo:** distinguish "unknown" permission from transport failure in preflight ([#545](https://github.com/misospace/pr-reviewer-action/issues/545)) ([dd27aaf](https://github.com/misospace/pr-reviewer-action/commit/dd27aaf8e71939721a8d32487a80b85ef38b0fbf)), closes [#539](https://github.com/misospace/pr-reviewer-action/issues/539)
* **forgejo:** make the Authorized Integration JWT cache thread-safe ([#547](https://github.com/misospace/pr-reviewer-action/issues/547)) ([57944ac](https://github.com/misospace/pr-reviewer-action/commit/57944ac4018ad7ff3f2cd1fd8da7481e673ee8cb)), closes [#538](https://github.com/misospace/pr-reviewer-action/issues/538)
* **precheck:** re-review on an unchanged diff when the blocker was CI state ([#550](https://github.com/misospace/pr-reviewer-action/issues/550)) ([267b862](https://github.com/misospace/pr-reviewer-action/commit/267b8628cc680c18c01390d5f0de1a2d3b2b3e1a))
* **precheck:** wire the [@ai-reviewer](https://github.com/ai-reviewer) dismiss directive into production ([#554](https://github.com/misospace/pr-reviewer-action/issues/554)) ([dd13151](https://github.com/misospace/pr-reviewer-action/commit/dd1315130eabe79480c42ae5355f444331e63e0e))


### Chores

* **tools:** rename dead tool_planning_* inputs to their actual purpose ([#552](https://github.com/misospace/pr-reviewer-action/issues/552)) ([75eefbc](https://github.com/misospace/pr-reviewer-action/commit/75eefbcb0bcfc396c86177ee31f4ca0369bfc046)), closes [#540](https://github.com/misospace/pr-reviewer-action/issues/540)


### Refactors

* **publish:** extract Publish step inline bash dispatcher to scripts/publish.sh ([#553](https://github.com/misospace/pr-reviewer-action/issues/553)) ([5b6b2cf](https://github.com/misospace/pr-reviewer-action/commit/5b6b2cf658ce634ba3e5b8eafe83ec2504600534)), closes [#541](https://github.com/misospace/pr-reviewer-action/issues/541)

## [2.3.0](https://github.com/misospace/pr-reviewer-action/compare/v2.2.1...v2.3.0) (2026-09-03)


### Features

* **carry_forward:** let a maintainer dismiss a carried finding ([#534](https://github.com/misospace/pr-reviewer-action/issues/534)) ([#535](https://github.com/misospace/pr-reviewer-action/issues/535)) ([623ec46](https://github.com/misospace/pr-reviewer-action/commit/623ec465546aaa3b6b868e74a27990f6afdd0a79))


### Bug Fixes

* **classifier:** stop matching bare route.&lt;ext&gt; in public_route_changes ([#532](https://github.com/misospace/pr-reviewer-action/issues/532)) ([e106089](https://github.com/misospace/pr-reviewer-action/commit/e10608958d74f3d9d18be0ae49a37a643047ab7e)), closes [#531](https://github.com/misospace/pr-reviewer-action/issues/531)
* **tools:** preserve standards evidence ([#542](https://github.com/misospace/pr-reviewer-action/issues/542)) ([d2412dc](https://github.com/misospace/pr-reviewer-action/commit/d2412dcb762a577547039e9db4bc9a3db4fed0fc))

## [2.2.1](https://github.com/misospace/pr-reviewer-action/compare/v2.2.0...v2.2.1) (2026-08-22)


### ⚠ BREAKING CHANGES

* **github-action:** Update action actions/setup-python (v5.6.0 → v7.0.0) ([#492](https://github.com/misospace/pr-reviewer-action/issues/492))
* **github-action:** Update action actions/upload-artifact (v4.6.2 → v7.0.1) ([#493](https://github.com/misospace/pr-reviewer-action/issues/493))
* **github-action:** Update action actions/checkout (v4.4.0 → v7.0.1) ([#491](https://github.com/misospace/pr-reviewer-action/issues/491))

### Features

* **action:** add fail_on_request_changes input to gate merges without a GitHub App ([#528](https://github.com/misospace/pr-reviewer-action/issues/528)) ([448b27b](https://github.com/misospace/pr-reviewer-action/commit/448b27bbef0fb612662aba7bbc5e7ff6d99950b1)), closes [#518](https://github.com/misospace/pr-reviewer-action/issues/518)


### Bug Fixes

* **classification:** pass impact pattern to awk via ENVIRON ([#481](https://github.com/misospace/pr-reviewer-action/issues/481)) ([787f619](https://github.com/misospace/pr-reviewer-action/commit/787f619da413617116b894f215e40b38feedeb6c))
* escalate on an empty completion instead of retrying the same model ([#525](https://github.com/misospace/pr-reviewer-action/issues/525)) ([3850b4a](https://github.com/misospace/pr-reviewer-action/commit/3850b4a86bb46e9f5df266cc0c5c14bf856ff443))
* **evidence:** scrub AI_PRIMARY_API_KEY, AI_SMART_API_KEY, LINEAR_API_KEY from provider env ([#522](https://github.com/misospace/pr-reviewer-action/issues/522)) ([322f88d](https://github.com/misospace/pr-reviewer-action/commit/322f88da78b03c7eeafa09a939e7495e3ed08976)), closes [#513](https://github.com/misospace/pr-reviewer-action/issues/513)
* give the native_loop verdict turn the real tool harness findings ([#527](https://github.com/misospace/pr-reviewer-action/issues/527)) ([edb0b02](https://github.com/misospace/pr-reviewer-action/commit/edb0b02bc4c5cc072f938ee3fe307978764bea3d))
* **precheck:** carry forward previous verdict on diff-unchanged skip ([#523](https://github.com/misospace/pr-reviewer-action/issues/523)) ([22b551e](https://github.com/misospace/pr-reviewer-action/commit/22b551ede8d66c443bbec18974f26fecf3d2f4df))
* resolve issue [#509](https://github.com/misospace/pr-reviewer-action/issues/509) ([#519](https://github.com/misospace/pr-reviewer-action/issues/519)) ([3d7459f](https://github.com/misospace/pr-reviewer-action/commit/3d7459f9ab4c4483e6b3ff14f0bb9b7ecb4454e7))
* route Forgejo auth header through 0600 curl --config file ([#486](https://github.com/misospace/pr-reviewer-action/issues/486)) ([e182061](https://github.com/misospace/pr-reviewer-action/commit/e182061739aad5bd32fe01361477103ed48e8e2a)), closes [#471](https://github.com/misospace/pr-reviewer-action/issues/471)
* **security:** restrict web_fetch URL scheme to http/https ([#479](https://github.com/misospace/pr-reviewer-action/issues/479)) ([7398d13](https://github.com/misospace/pr-reviewer-action/commit/7398d137f2efde9a964c408525060c480592316f)), closes [#468](https://github.com/misospace/pr-reviewer-action/issues/468)
* **ssrf:** gate host allowlist on resolved IP ([#520](https://github.com/misospace/pr-reviewer-action/issues/520)) ([b917fb2](https://github.com/misospace/pr-reviewer-action/commit/b917fb29aac8ecee9dc376194b2157c2913c77ad)), closes [#510](https://github.com/misospace/pr-reviewer-action/issues/510)
* update README from [@v1](https://github.com/v1) to [@v2](https://github.com/v2) and fix stale self-review section ([#487](https://github.com/misospace/pr-reviewer-action/issues/487)) ([b03949b](https://github.com/misospace/pr-reviewer-action/commit/b03949b530981cf1bb8d8f49d5f09636652f7b84)), closes [#470](https://github.com/misospace/pr-reviewer-action/issues/470)


### Chores

* **ci:** add gitleaks secret-scan step to validate job ([#521](https://github.com/misospace/pr-reviewer-action/issues/521)) ([fc3b02d](https://github.com/misospace/pr-reviewer-action/commit/fc3b02d6915c75944fff99d260533c0a757b8fe0))
* **ci:** add shellcheck to CI ([#467](https://github.com/misospace/pr-reviewer-action/issues/467)) ([61ec936](https://github.com/misospace/pr-reviewer-action/commit/61ec936b69a39af96b0be779bcb0af88e4446684))
* **ci:** pin test dependencies in requirements.txt for reproducible builds ([#526](https://github.com/misospace/pr-reviewer-action/issues/526)) ([91de1d7](https://github.com/misospace/pr-reviewer-action/commit/91de1d772d475dac21d3d56976821fbf0e044c00)), closes [#514](https://github.com/misospace/pr-reviewer-action/issues/514)
* release 2.2.1 ([#506](https://github.com/misospace/pr-reviewer-action/issues/506)) ([5669812](https://github.com/misospace/pr-reviewer-action/commit/566981250c0409662b2c6be638316e43085ae31e))


### Documentation

* clarify ai-pr-review-sha marker value in emit_review_markers ([#503](https://github.com/misospace/pr-reviewer-action/issues/503)) ([07b28c6](https://github.com/misospace/pr-reviewer-action/commit/07b28c6e56eb0d840036e526f2b3c00b14dd948e)), closes [#484](https://github.com/misospace/pr-reviewer-action/issues/484)
* issue contract for the autonomous loop ([#483](https://github.com/misospace/pr-reviewer-action/issues/483)) ([1243840](https://github.com/misospace/pr-reviewer-action/commit/12438401f09847793834fda84b888fa3a4c7a51b))


### Continuous Integration

* **github-action:** Update action actions/checkout (v4.4.0 → v7.0.1) ([#491](https://github.com/misospace/pr-reviewer-action/issues/491)) ([e002f7b](https://github.com/misospace/pr-reviewer-action/commit/e002f7b81aa960122c913768e7133bf5b0852487))
* **github-action:** Update action actions/setup-python (v5.6.0 → v7.0.0) ([#492](https://github.com/misospace/pr-reviewer-action/issues/492)) ([582e3c2](https://github.com/misospace/pr-reviewer-action/commit/582e3c2d41dc3a2d3138791290d72acb174e6b25))
* **github-action:** Update action actions/upload-artifact (v4.6.2 → v7.0.1) ([#493](https://github.com/misospace/pr-reviewer-action/issues/493)) ([caad320](https://github.com/misospace/pr-reviewer-action/commit/caad3205b2219eb0913b10fdddd710f9749cc167))
