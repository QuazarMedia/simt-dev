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
    url "https://github.com/QuazarMedia/simt-dev/releases/download/v0.18.0/simt-dev-0.18.0-darwin-arm64"
    sha256 "d19861aa7bd82ce7a6d4c1a2adbd4b5cf265b86c0a88e2349f76a8733c304919"
  elsif OS.mac?
    url "https://github.com/QuazarMedia/simt-dev/releases/download/v0.18.0/simt-dev-0.18.0-darwin-x64"
    sha256 "3f09a2f0d507f1105be11f7449d6b020ee548d3cbdbf51e5b053d1729c95d787"
  else
    url "https://github.com/QuazarMedia/simt-dev/releases/download/v0.18.0/simt-dev-0.18.0-linux-x64"
    sha256 "524d278bce465a32f227662052e1bebd7f28812aff1913b83d12ede7d451bf5e"
  end

  def install
    bin.install Dir["simt-dev-#{version}-*"].first => "simt"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/simt --version")
    assert_match "ADR-018", shell_output("#{bin}/simt rules why ADR-018")
  end
end
