import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.File;
import javax.imageio.ImageIO;

public final class GenerateIcons {
    private static final int[] SIZES = {48, 72, 96, 144, 192};
    private static final String[] DENSITIES = {
        "mipmap-mdpi", "mipmap-hdpi", "mipmap-xhdpi", "mipmap-xxhdpi", "mipmap-xxxhdpi"
    };

    private GenerateIcons() {}

    public static void main(String[] args) throws Exception {
        if (args.length != 2) {
            throw new IllegalArgumentException("Usage: GenerateIcons <image-file> <android-res-dir>");
        }
        File source = new File(args[0]);
        File res = new File(args[1]);
        BufferedImage input = ImageIO.read(source);
        if (input == null) {
            throw new IllegalArgumentException("App icon must be a valid PNG, JPEG or WebP image supported by ImageIO.");
        }
        if (input.getWidth() < 64 || input.getHeight() < 64) {
            throw new IllegalArgumentException("App icon must be at least 64 x 64 pixels.");
        }

        for (int i = 0; i < SIZES.length; i++) {
            File folder = new File(res, DENSITIES[i]);
            if (!folder.isDirectory() && !folder.mkdirs()) {
                throw new IllegalStateException("Could not create Android icon folder: " + folder);
            }
            BufferedImage scaled = centerCrop(input, SIZES[i]);
            ImageIO.write(scaled, "png", new File(folder, "ic_launcher.png"));
            ImageIO.write(scaled, "png", new File(folder, "ic_launcher_round.png"));
        }

        removeAdaptiveIconXml(new File(res, "mipmap-anydpi-v26"));
        System.out.println("Generated launcher icons for mdpi, hdpi, xhdpi, xxhdpi and xxxhdpi.");
    }

    private static BufferedImage centerCrop(BufferedImage source, int size) {
        int side = Math.min(source.getWidth(), source.getHeight());
        int x = (source.getWidth() - side) / 2;
        int y = (source.getHeight() - side) / 2;
        BufferedImage output = new BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB);
        Graphics2D graphics = output.createGraphics();
        graphics.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BICUBIC);
        graphics.setRenderingHint(RenderingHints.KEY_RENDERING, RenderingHints.VALUE_RENDER_QUALITY);
        graphics.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
        graphics.drawImage(source, 0, 0, size, size, x, y, x + side, y + side, null);
        graphics.dispose();
        return output;
    }

    private static void removeAdaptiveIconXml(File folder) {
        if (!folder.isDirectory()) return;
        for (String name : new String[]{"ic_launcher.xml", "ic_launcher_round.xml"}) {
            File file = new File(folder, name);
            if (file.exists() && !file.delete()) {
                throw new IllegalStateException("Could not remove adaptive icon template: " + file);
            }
        }
    }
}
