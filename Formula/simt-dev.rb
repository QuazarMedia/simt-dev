# The Homebrew formula: `brew install QuazarMedia/homebrew-tap/simt-dev`.
#
# The tap is a mirror of this file, and the two are rewritten by the publish
# workflow when a tag is pushed - the committed values are always those of the
# last release, never a placeholder.
#
# The formula installs the single-file binary: the same payload the npm package
# ships, wrapped in a pinned Node runtime (a Node Single-Executable Application).
# The binary materializes that payload to $XDG_CACHE_HOME/simt-dev (or
# ~/.cache/simt-dev) on first run, so no Node toolchain is required - this is
# the channel for repositories that do not use npm.

class SimtDev < Formula
  desc "Intelligence amplifier for AI coding agents, adopted by one command"
  homepage "https://github.com/QuazarMedia/simt-dev"
  license "Apache-2.0"

  if OS.mac? && Hardware::CPU.arm?
    url "https://github.com/QuazarMedia/simt-dev/releases/download/v0.16.0/simt-dev-0.16.0-darwin-arm64"
    sha256 "65f6ddd6f84e80e5597d6f881f676c55b7c65d872820e2f0706b7151d0931cdd"
  elsif OS.mac?
    url "https://github.com/QuazarMedia/simt-dev/releases/download/v0.16.0/simt-dev-0.16.0-darwin-x64"
    sha256 "39cea92caa8dfd05f47c8bff418920820fd530d0d0bb860323588dddcca1d1a5"
  else
    url "https://github.com/QuazarMedia/simt-dev/releases/download/v0.16.0/simt-dev-0.16.0-linux-x64"
    sha256 "3e91e87278d24d02f70cf53194d3d9e6c021d86da2fb8afc20b7a26878244744"
  end

  def install
    bin.install Dir["simt-dev-#{version}-*"].first => "simt"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/simt --version")
    assert_match "ADR-018", shell_output("#{bin}/simt rules why ADR-018")
  end
end
