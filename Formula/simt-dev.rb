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
    url "https://github.com/QuazarMedia/simt-dev/releases/download/v0.17.0/simt-dev-0.17.0-darwin-arm64"
    sha256 "1928fcf4bf30c3580cf6750d5ec74baee74a665b6479a6bc0dba1829de26e3aa"
  elsif OS.mac?
    url "https://github.com/QuazarMedia/simt-dev/releases/download/v0.17.0/simt-dev-0.17.0-darwin-x64"
    sha256 "0beb4d9fd38759e8bc79b0e0b3dd34fd4069270ebe832446e415fb46db691578"
  else
    url "https://github.com/QuazarMedia/simt-dev/releases/download/v0.17.0/simt-dev-0.17.0-linux-x64"
    sha256 "0766cc23cae11d6298428db9d2cfe746bf073a082e1f6ed3d78fe061c538cf35"
  end

  def install
    bin.install Dir["simt-dev-#{version}-*"].first => "simt"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/simt --version")
    assert_match "ADR-018", shell_output("#{bin}/simt rules why ADR-018")
  end
end
