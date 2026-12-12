import { expect, it } from "vitest";
import JSZip from "jszip";
import { extractPresentationText } from "./officeText";

it("follows slide relationships and joins formatted runs without double decoding", async () => {
  const zip = new JSZip();
  zip.file("ppt/presentation.xml", '<p:presentation><p:sldIdLst><p:sldId r:id="r2"/><p:sldId r:id="r1"/></p:sldIdLst></p:presentation>');
  zip.file("ppt/_rels/presentation.xml.rels", '<Relationships><Relationship Id="r1" Target="slides/slide1.xml"/><Relationship Id="r2" Target="slides/slide2.xml"/></Relationships>');
  zip.file("ppt/slides/slide1.xml", "<a:p><a:r><a:t>Next</a:t></a:r></a:p>");
  zip.file("ppt/slides/slide2.xml", "<a:p><a:r><a:t>Indemn</a:t></a:r><a:r><a:rPr b=\"1\"/><a:t>ification</a:t></a:r><a:r><a:t> cap: &amp;lt;5%</a:t></a:r><a:br/><a:r><a:t>End</a:t></a:r></a:p>");
  const text = await extractPresentationText(await zip.generateAsync({ type: "nodebuffer" }));
  expect(text).toBe("## Slide 1\n\nIndemnification cap: &lt;5%\nEnd\n\n## Slide 2\n\nNext");
});

it("decodes numeric XML references once, including supplementary characters", async () => {
  const zip = new JSZip();
  zip.file("ppt/slides/slide1.xml", "<a:p><a:r><a:t>&#xA7; 1 &#167; 2 &#128512; &amp;#167;</a:t></a:r></a:p>");
  expect(await extractPresentationText(await zip.generateAsync({ type: "nodebuffer" })))
    .toBe("## Slide 1\n\n§ 1 § 2 😀 &#167;");
});

it("follows the main slide list regardless of namespace prefixes", async () => {
  const zip = new JSZip();
  zip.file("ppt/presentation.xml", `<pres:presentation
    xmlns:pres="http://schemas.openxmlformats.org/presentationml/2006/main"
    xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main">
    <pres:sldIdLst><pres:sldId id="256" rel:id="r1"/></pres:sldIdLst>
    <pres:extLst><p14:section><p14:sldIdLst><p14:sldId id="256"/></p14:sldIdLst></p14:section></pres:extLst>
  </pres:presentation>`);
  zip.file("ppt/_rels/presentation.xml.rels", `<rels:Relationships xmlns:rels="http://schemas.openxmlformats.org/package/2006/relationships">
    <rels:Relationship Id="r1" Target="slides/slide1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide"/>
  </rels:Relationships>`);
  zip.file("ppt/slides/slide1.xml", '<draw:p xmlns:draw="http://schemas.openxmlformats.org/drawingml/2006/main"><draw:r><draw:t>Payment</draw:t></draw:r></draw:p>');
  expect(await extractPresentationText(await zip.generateAsync({ type: "nodebuffer" })))
    .toBe("## Slide 1\n\nPayment");
});
